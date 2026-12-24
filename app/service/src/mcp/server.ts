import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { personZone, UNKNOWN_ZONE } from "../accounts/zone.ts";
import type { BlobStore } from "../attachments/blob.ts";
import { findDownloadable } from "../attachments/store.ts";
import type { Db, Queryable } from "../db.ts";
import { AppError } from "../errors.ts";
import { errandsNotBuilt, type AskTool } from "../errands/seams.ts";
import { askerLine, readPrefix } from "../agents/context.ts";
import { profileOf, type ExternalProfile } from "../agents/external/profile.ts";
import type { Product } from "../agents/external/kind.ts";
import { fenceRun, ledgerRead, writeLedger, type FencedRun, type RunLedger } from "../agents/external/tokens.ts";
import { nothingGiven, readLine, type Given } from "../agents/given.ts";
import {
  CALL_ATTACHMENT_MAX_BYTES,
  CALL_FILE_MAX_CHARS,
  FILE_MAX_CHARS,
  fileText,
  IMAGE_MAX_BYTES,
  IMAGES_PER_CALL,
  MODEL_IMAGE_MIMES,
  PDF_MAX_BYTES,
  startsLikeText,
  UTF8_MAX_BYTES_PER_CHAR,
} from "../agents/runtime/context.ts";
import { OVER_CAP, refusedInput, UNUSABLE } from "../agents/runtime/loop.ts";
import { TOOL_MATERIAL, withoutMark } from "../agents/runtime/prompt.ts";
import { ASK_AGENT, askAgentsOnlySpec, runAskAgent } from "../agents/tools/ask.ts";
import { BAD_FROM, CANNOT_READ, FILE_MISSING, FILE_NOT_SEEN, FROM_PAST_END, NO_SUCH_FILE, READ_ON } from "../agents/tools/file.ts";
import type { RunScope } from "../agents/tools/index.ts";
import { fileNumber } from "../agents/tools/refs.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §4.2, §4.4, §3.2; task M1, the RUN-TOKEN part): the MCP endpoint an external Agent's
 * accepted run calls with its run token (agents/external/tokens.ts) — the `mcp` of `run.offer`. Streamable HTTP, JSON answers only: one
 * JSON-RPC request a POST (`initialize`, `ping`, `tools/list`, `tools/call`), a notification answered 202, no stream (GET 405).
 *
 * Every request is fenced first (`fenceRun`: one statement, §4.2) and refused 401 `stale` otherwise, before anything is read. The tools:
 * - `read_more {before?}`: the plan's earlier part — after the run's asker's line (`askerLine`, a group; 0 elsewhere) and before both
 *   where the envelope's history began (`RunLedger.shownFrom`) and the run's last call (`covers_seq`). Rendered by the renderer
 *   (`ReadMore`: `DbAgentPort.readMore`, agents/external/earlier.ts — the planner's own loader over that window, every file by its name);
 *   its `next` is kept only inside that window, and an empty page is `NOTHING_EARLIER`.
 * - `read_attachment {ref, from?}`: only a ref the plan offered (`RunLedger.offered`), re-checked as the Agent may see it NOW in this
 *   conversation after its line and at most its last call (`findDownloadable`, the file tool's one statement), served by the in-site
 *   rules (`MODEL_IMAGE_MIMES`, the profile's `vision` / `pdf`, 5 MiB / 10 MiB / 100 000 characters a file, `fileText`, the run's mark
 *   taken out), under ONE cumulative allowance per run across the envelope and every fetch (10 images, 200 000 characters, 20 MiB),
 *   kept in `agent_runs.fetched` under the run's row lock. The blob is read OUTSIDE any transaction; the allowance is charged after it,
 *   under the lock, against what was actually served (a fetch that no longer fits is refused then, and recorded).
 * - `ask_agent`: only when `mayAsk` allowed it at preparation (`agent_runs.may_ask`); once a reply (`OVER_CAP`); `not_now` after any
 *   earlier tool result of the run — the in-site tool itself (`askAgentTool`), over the errands' ask (`AskTool`, S7's `askOfExternalRun`: a
 *   seam), called outside any transaction.
 * Any other name is `UNUSABLE`, as a tool not offered is in-site. Every call answered for a fenced run is counted on its row
 * (`RunLedger.results`). LOCK ORDER: the run's row alone (`fenceRun(…, lock)`), then the clock. Nothing here logs a token, a ref's file
 * name or text, a page, or an answer: only run ids, tool names and codes.
 */

/** Where the endpoint is served (the `mcp` of `run.offer`, S2). */
export const RUN_MCP_PATH = "/api/mcp/run";
/** The protocol versions answered; a client asking another is answered the newest. */
export const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export const READ_MORE = "read_more";
export const READ_ATTACHMENT = "read_attachment";

// The fixed sentences the model is answered with (tool sentences, never posted).
export const NOTHING_EARLIER = "前面没有更早的内容了。";
export const BAD_BEFORE = "before 要写 1 或更大的整数。";
export const FILE_LIMIT = "这个文件只能读前 10 万个字。";
export const TOO_LARGE = "这个文件太大了，读不了。";
export const ALLOWANCE_SPENT = "这次回复能读的附件已经读满了，请用已经读到的内容回答。";

/** A page of the plan's earlier part, as the renderer writes it (S5): its text, and where to go on (`before` of the next call), or null. */
export interface EarlierPage {
  text: string;
  next: number | null;
  /** What a page that holds something put before the run (agents/given.ts); absent: not known, so read as somebody else's text. */
  given?: Given;
}
/**
 * The renderer of the plan's earlier part (`DbAgentPort.readMore`, agents/external/earlier.ts): the messages of `run` placed after
 * `window.after` and before `window.before`, as the envelope's history renders them (labels with the run's mark, quotes; a file by its
 * name — a page offers no ref), newest kept; `text` empty when the window holds nothing. Null: it cannot.
 */
export type ReadMore = (q: Queryable, run: FencedRun, window: { after: number; before: number }) => Promise<EarlierPage | null>;

export interface RunMcpDeps {
  db: Db;
  blobs: BlobStore;
  log: { info(o: object, m?: string): void; error(o: object, m?: string): void };
  /** The clock (read after every lock). */
  now?: () => Date;
  /** The renderer (`DbAgentPort.readMore()`); absent: `read_more` is `UNUSABLE`. */
  readMore?: ReadMore;
  /** The errands' ask for an external run (S7's `askOfExternalRun`, `AskTool`'s shape); absent: `ask_agent` is `UNUSABLE`. */
  ask?: AskTool;
  /** The site's accounting day (`Config.siteTimezone`): when an owner's spent errands of the day start again; default UTC, as the config's. */
  siteTimezone?: string;
  /** The profile a product's runs are planned with (`profileOf`). */
  profile?: (product: Product) => ExternalProfile;
  /**
   * Calls a minute one VERIFIED token may make (`RUN_MCP_CALLS_PER_MINUTE`, scaled by the site's rate-limit scale); absent: not limited
   * (the endpoint's own tests). Needs `@fastify/rate-limit` registered on `app` (app.ts). Counted once the token has passed its fence:
   * a token that does not pass is 401 and counts only toward the site's ceiling per client address (app.ts), like any request — never a
   * budget of its own, which a caller could make afresh with every made-up token. Over it: 429, nothing read, nothing spent.
   */
  perMinute?: number;
}

/**
 * Design §5.1: 60 calls a minute per run token. A reply reads a handful of pages and files; a product looping on a tool is stopped
 * here, before the run's own allowance (its ledger) is read under a lock for every call.
 */
export const RUN_MCP_CALLS_PER_MINUTE = 60;

interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const READ_MORE_TOOL: McpTool = {
  name: READ_MORE,
  description: "读这段对话里比你已经看到的更早的内容（不会超出你能看到的范围）。一次读一部分：结果里有 next 时，把它作为 before 接着读更早的。",
  inputSchema: {
    type: "object",
    properties: { before: { type: "integer", description: "读这个位置之前的内容；不写就从你已经看到的最早处往前读。" } },
    additionalProperties: false,
  },
};
const READ_ATTACHMENT_TOOL: McpTool = {
  name: READ_ATTACHMENT,
  description: "读对话里一个附件，用文件编号（文件名前面的那个，原样照抄）。文本一次读一部分：还有没读的时候会给出 next，用 from 接着读。",
  inputSchema: {
    type: "object",
    properties: { ref: { type: "string", description: "文件编号，原样照抄。" }, from: { type: "integer", description: "文本从第几个字开始读，默认 0。" } },
    required: ["ref"],
    additionalProperties: false,
  },
};
/** The in-site tool, described for an Agent that asks Agents only (agents/tools/ask.ts `askAgentsOnlySpec`). */
const ASK_TOOL: McpTool = { name: askAgentsOnlySpec.name, description: askAgentsOnlySpec.description, inputSchema: askAgentsOnlySpec.parameters as Record<string, unknown> };
/** The names a log line may carry (anything else a caller sends is logged `other`). */
const KNOWN_TOOLS: ReadonlySet<string> = new Set([READ_MORE, READ_ATTACHMENT, ASK_AGENT]);

/** What a call answers: its output (the first text block, as JSON), any image or PDF block after it, and whether it is a refusal. */
interface Answer {
  output: Record<string, unknown>;
  blocks?: Array<Record<string, unknown>>;
}
const refused = (sentence: string): Answer => ({ output: { error: sentence } });
const STALE = Symbol("stale");
type Stale = typeof STALE;
/** (EI-4) A tool that failed and whose failure could not be answered either: a fixed JSON-RPC error, nothing of the error itself. */
const FAILED = Symbol("failed");
type Failed = typeof FAILED;

/** The tools run `run` is offered: `ask_agent` only when `mayAsk` allowed it at preparation. */
export const runTools = (run: Pick<FencedRun, "mayAsk">): McpTool[] => [READ_MORE_TOOL, READ_ATTACHMENT_TOOL, ...(run.mayAsk ? [ASK_TOOL] : [])];

/** The token of an `Authorization: Bearer …` header, or null. (With the JSON-RPC shapes below, also agents/external/cloud/mcp.ts's.) */
export function bearer(header: string | undefined): string | null {
  const m = /^Bearer ([^\s]+)$/.exec(header ?? "");
  return m ? m[1]! : null;
}

export interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}
export const isRequest = (b: unknown): b is RpcRequest =>
  typeof b === "object" && b !== null && !Array.isArray(b) && (b as RpcRequest).jsonrpc === "2.0" && typeof (b as RpcRequest).method === "string";
export const rpcError = (id: RpcRequest["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** Serves the endpoint on `app` (the site's app wires it: app.ts, a written need). */
export function registerRunMcp(app: FastifyInstance, deps: RunMcpDeps): void {
  const now = deps.now ?? (() => new Date());
  const tools = new RunTools(deps, now);

  const stale = (reply: FastifyReply, id: RpcRequest["id"]) => {
    deps.log.info({ metric: "run_token_refused" }, "external run token: refused");
    return reply.code(401).header("www-authenticate", 'Bearer error="invalid_token"').send(rpcError(id, -32001, "stale"));
  };

  app.get(RUN_MCP_PATH, async (_req, reply) => reply.code(405).header("allow", "POST").send());
  // The route has no rate limit of its own (which would replace the site's ceiling per address with a key the caller chooses): every
  // request counts toward that ceiling, and a token that passed its fence has `perMinute` of its own besides. The key is a digest of
  // the token — never the token.
  const tokenKeys = new WeakMap<FastifyRequest, string>();
  const perToken =
    deps.perMinute === undefined ? null : app.createRateLimit({ max: deps.perMinute, timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => tokenKeys.get(req) ?? "" });
  app.post(RUN_MCP_PATH, async (req, reply) => {
    const raw = bearer(req.headers.authorization);
    const body: unknown = req.body;
    const id = isRequest(body) ? body.id : null;
    const run = raw === null ? null : await fenceRun(deps.db, raw, now);
    if (raw === null || run === null) return stale(reply, id);
    if (perToken !== null) {
      tokenKeys.set(req, `mcp:${createHash("sha256").update(raw).digest("base64url")}`);
      const counted = await perToken(req);
      if ("isExceeded" in counted && counted.isExceeded) throw new AppError(429, "rate_limited");
    }
    if (!isRequest(body)) return reply.code(400).send(rpcError(null, -32600, "one JSON-RPC 2.0 request a POST"));
    if (body.id === undefined) return reply.code(202).send();
    const ok = (result: unknown) => reply.code(200).send({ jsonrpc: "2.0", id: body.id, result });
    switch (body.method) {
      case "initialize": {
        const asked = (body.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        const version = (MCP_VERSIONS as readonly unknown[]).includes(asked) ? asked : MCP_VERSIONS[0];
        return ok({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "haiyo", version: "1" } });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: runTools(run) });
      case "tools/call": {
        const params = body.params as { name?: unknown; arguments?: unknown } | undefined;
        const name = typeof params?.name === "string" ? params.name : "";
        // Omitted arguments are no arguments (MCP's `arguments` is optional): `{}`.
        const given = params?.arguments === undefined ? {} : params.arguments;
        const args = typeof given === "object" && given !== null && !Array.isArray(given) ? (given as Record<string, unknown>) : null;
        const answer = await tools.call(raw, run, name, args);
        if (answer === STALE) return stale(reply, body.id);
        if (answer === FAILED) return reply.code(200).send(rpcError(body.id, -32603, "tool failed"));
        const isError = "error" in answer.output;
        return ok({ content: [{ type: "text", text: JSON.stringify(answer.output) }, ...(answer.blocks ?? [])], ...(isError ? { isError: true } : {}) });
      }
      default:
        return reply.code(200).send(rpcError(body.id, -32601, "method not found"));
    }
  });
}

/** The run token's tools (one instance an endpoint). */
class RunTools {
  constructor(
    private readonly deps: RunMcpDeps,
    private readonly now: () => Date,
  ) {}

  /** Run `name` for fenced run `run` (fenced again, locked, wherever its ledger is written). Any failure is `UNUSABLE`, counted. */
  async call(raw: string, run: FencedRun, name: string, args: Record<string, unknown> | null): Promise<Answer | Stale | Failed> {
    try {
      if (name === READ_MORE && args !== null) return await this.readMore(raw, run, args);
      if (name === READ_ATTACHMENT && args !== null) return await this.readAttachment(raw, run, args);
      if (name === ASK_AGENT) return await this.ask(raw);
      return await this.answered(raw, refused(UNUSABLE));
    } catch {
      this.failed(run, name);
      // (EI-4) Telling the product so can fail as the tool did (the database gone): the failure is this call's alone — a fixed
      // JSON-RPC error by the caller, its own line here, and nothing of it thrown into the framework's error log.
      try {
        return await this.answered(raw, refused(UNUSABLE));
      } catch {
        this.deps.log.error({ code: "tool_failed", runId: run.runId }, "external run tool: its failure could not be answered");
        return FAILED;
      }
    }
  }

  /** Logs a failed tool with fixed codes only: never the caller's tool name nor anything of the error (its name included). */
  private failed(run: FencedRun, name: string): void {
    this.deps.log.error({ runId: run.runId, tool: KNOWN_TOOLS.has(name) ? name : "other", code: "tool_failed" }, "external run: a tool failed");
  }

  /**
   * Where run `run`'s tools start (exclusive): the later of the plan's own boundary (`RunLedger.historyAfter`, as the plan drew it) and,
   * in a group, the asker's line as it is now — so neither an asker who left since nor a recomputation reaches back past the plan.
   */
  private async line(run: FencedRun): Promise<number> {
    return Math.max(run.ledger.historyAfter, run.place === "group" ? await askerLine(this.deps.db, run.runId) : 0);
  }

  /**
   * In one transaction: run token `raw`'s run fenced again, its row locked, the clock read after; `decide` makes the answer and the
   * ledger it leaves (every answered call counted, `results`), written there. `STALE` when the run is no longer the token's.
   */
  private settle<T>(raw: string, decide: (run: FencedRun, ledger: RunLedger) => { ledger: RunLedger; out: T }): Promise<T | Stale> {
    return this.deps.db.tx(async (t) => {
      const run = await fenceRun(t, raw, this.now, true);
      if (run === null) return STALE;
      const d = decide(run, { ...run.ledger, results: run.ledger.results + 1 });
      await writeLedger(t, run.runId, d.ledger);
      return d.out;
    });
  }

  private answered(raw: string, out: Answer): Promise<Answer | Stale> {
    return this.settle(raw, (_run, ledger) => ({ ledger, out }));
  }

  private async readMore(raw: string, run: FencedRun, args: Record<string, unknown>): Promise<Answer | Stale> {
    if (args.before !== undefined && (!isCount(args.before) || args.before < 1)) return this.answered(raw, refused(BAD_BEFORE));
    const after = await this.line(run);
    const bound = Math.min(run.ledger.shownFrom ?? run.coversSeq + 1, run.coversSeq + 1);
    const before = Math.min((args.before as number | undefined) ?? bound, bound);
    // (EI-3) A plan narrowed to its owner's own words pages in nothing of anyone else's: outside the owner's own conversation there is
    // nothing earlier for it (narrower than "the owner's earlier words" on purpose, until the renderer of the earlier part filters them).
    const narrowed = run.ledger.projection === "owner_words" && run.place !== "own";
    if (narrowed || before <= after + 1) return this.answered(raw, { output: { about: TOOL_MATERIAL, text: "", next: null, note: NOTHING_EARLIER } });
    const page = this.deps.readMore ? await this.deps.readMore(this.deps.db, run, { after, before }) : null;
    if (page === null) return this.answered(raw, refused(UNUSABLE));
    // A window that holds nothing the Agent may be shown (the renderer's empty page) is said as the end is: nothing earlier.
    if (page.text === "") return this.answered(raw, { output: { about: TOOL_MATERIAL, text: "", next: null, note: NOTHING_EARLIER } });
    const next = page.next !== null && page.next > after + 1 && page.next < before ? page.next : null;
    const given = page.given ?? { ...nothingGiven(), foreign: true };
    return this.settle(raw, (_run, l) => ({ ledger: ledgerRead(run.runId, l, given), out: { output: { about: TOOL_MATERIAL, text: page.text, next } } }));
  }

  /** Whether attachment `attachmentId` is a file of a message the run's owner sent in the run's conversation. */
  private async ownersFile(run: FencedRun, attachmentId: string): Promise<boolean> {
    const { rows } = await this.deps.db.query(
      `select 1 from attachments a join messages m on m.id = a.message_id and m.conversation_id = a.conversation_id
        where a.id = $1 and a.conversation_id = $2 and m.sender_id = $3`,
      [attachmentId, run.conversationId, run.ownerId],
    );
    return rows.length === 1;
  }

  private async readAttachment(raw: string, run: FencedRun, args: Record<string, unknown>): Promise<Answer | Stale> {
    const ref = args.ref;
    const from = args.from ?? 0;
    if (typeof ref !== "string" || !isCount(from)) return this.answered(raw, refused(refusedInput(args, READ_ATTACHMENT_TOOL.inputSchema)));
    if (from < 0) return this.answered(raw, refused(BAD_FROM));
    // The number in any form the in-site file tool reads (`fileNumber`: `f1`, `〔f1〕`, ` F1 `), as the plan's refs are kept.
    const key = fileNumber(ref);
    const attachmentId = Object.hasOwn(run.ledger.offered, key) ? run.ledger.offered[key]! : null;
    if (attachmentId === null) return this.answered(raw, refused(NO_SUCH_FILE));
    // Re-checked now: the Agent as reader, this conversation, after the run's line, at most its last call (the file tool's statement).
    const after = await this.line(run);
    const found = await findDownloadable(this.deps.db, run.agentId, attachmentId, { conversationId: run.conversationId, after, upTo: run.coversSeq }, true);
    if (found === null) return this.answered(raw, refused(FILE_NOT_SEEN));
    // (EI-3) A plan narrowed to its owner's own words serves only a file of the owner's own message — whatever the ledger offered.
    if (run.ledger.projection === "owner_words" && !(await this.ownersFile(run, attachmentId))) return this.answered(raw, refused(FILE_NOT_SEEN));
    const profile = (this.deps.profile ?? profileOf)(run.product);
    const clean = (s: string): string => withoutMark(s, run.mark);
    const name = clean(found.name);
    const spent = run.ledger;

    if (found.inline || found.mime === "application/pdf") {
      const image = found.inline;
      if (image ? !MODEL_IMAGE_MIMES.has(found.mime) || !profile.vision : !profile.pdf) return this.answered(raw, refused(CANNOT_READ));
      if (found.size > (image ? IMAGE_MAX_BYTES : PDF_MAX_BYTES)) return this.answered(raw, refused(TOO_LARGE));
      const fits = (l: RunLedger): boolean => (!image || l.images < IMAGES_PER_CALL) && l.bytes + found.size <= CALL_ATTACHMENT_MAX_BYTES;
      if (!fits(spent)) return this.charged(raw, () => null);
      const got = await readPrefix(this.deps.blobs, found.blobKey, found.size);
      if (got === null || !got.complete) return this.answered(raw, refused(FILE_MISSING));
      const data = got.data.toString("base64");
      const block = image ? { type: "image", mimeType: found.mime, data } : { type: "resource", resource: { uri: `haiyo:attachment/${key}`, mimeType: found.mime, blob: data } };
      return this.charged(raw, (l) => (fits(l) ? { spent: { images: image ? 1 : 0, chars: 0, bytes: found.size }, out: { output: { about: TOOL_MATERIAL, name, kind: image ? "image" : "pdf" }, blocks: [block] } } : null));
    }

    if (from >= FILE_MAX_CHARS) return this.answered(raw, refused(FILE_LIMIT));
    const charsLeft = Math.min(CALL_FILE_MAX_CHARS - spent.chars, CALL_ATTACHMENT_MAX_BYTES - spent.bytes);
    if (charsLeft <= 0) return this.charged(raw, () => null);
    const upTo = Math.min(FILE_MAX_CHARS, from + charsLeft);
    const got = await readPrefix(this.deps.blobs, found.blobKey, Math.min(found.size, upTo * UTF8_MAX_BYTES_PER_CHAR), { probe: startsLikeText });
    if (got === null) return this.answered(raw, refused(FILE_MISSING));
    const text = fileText(got.data, got.complete, upTo);
    if (text === null) return this.answered(raw, refused(CANNOT_READ));
    const shown = Array.from(text.text);
    // `fileText` marks a text it cut after the characters of the file it shows.
    const more = shown.length > text.chars;
    const rest = shown.slice(0, text.chars).slice(from);
    if (rest.length === 0) return this.answered(raw, refused(FROM_PAST_END));
    // Charged under the lock against the ledger as it is now: the most whole characters of `rest` whose served text (the mark taken
    // out) fits both what is left of the characters and of the bytes. `from` and `next` count the file's own characters.
    return this.charged(raw, (l) => {
      const page = (n: number): string => clean(rest.slice(0, n).join(""));
      const fits = (s: string): boolean => Array.from(s).length <= CALL_FILE_MAX_CHARS - l.chars && Buffer.byteLength(s, "utf8") <= CALL_ATTACHMENT_MAX_BYTES - l.bytes;
      // Found by halving (as the file tool finds its page); 0 always fits.
      let [low, high] = [0, rest.length];
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits(page(mid))) low = mid;
        else high = mid - 1;
      }
      if (low === 0) return null;
      const slice = page(low);
      const end = from + low;
      const goesOn = low < rest.length || more;
      // The file goes on: past this page (`next`), or past what one file may show (`FILE_LIMIT`, said, never silent).
      const next = goesOn && end < FILE_MAX_CHARS ? end : null;
      const note = next !== null ? { note: READ_ON } : goesOn ? { note: FILE_LIMIT } : {};
      const out = { about: TOOL_MATERIAL, name, from, next, ...note, text: slice };
      return { spent: { images: 0, chars: Array.from(slice).length, bytes: Buffer.byteLength(slice, "utf8") }, out: { output: out } };
    });
  }

  /** Charges what `serve` says it served against the ledger as it is now (locked); null: it no longer fits — refused and recorded. */
  private charged(raw: string, serve: (l: RunLedger) => { spent: { images: number; chars: number; bytes: number }; out: Answer } | null): Promise<Answer | Stale> {
    return this.settle(raw, (run, l) => {
      const served = serve(l);
      if (served === null) return { ledger: { ...l, refused: l.refused + 1 }, out: refused(ALLOWANCE_SPENT) };
      // A file is somebody else's text to the run from here on, with the addresses it holds (a picture's or a PDF's are not read here).
      const given = nothingGiven();
      readLine(given, String((served.out.output as { text?: unknown }).text ?? ""), true);
      const charged = { ...l, images: l.images + served.spent.images, chars: l.chars + served.spent.chars, bytes: l.bytes + served.spent.bytes };
      return { ledger: ledgerRead(run.runId, charged, given), out: served.out };
    });
  }

  private async ask(raw: string): Promise<Answer | Stale> {
    const claimed = await this.settle(raw, (run, l): { ledger: RunLedger; out: Answer | { run: FencedRun; earlier: number } } => {
      if (!run.mayAsk) return { ledger: l, out: refused(UNUSABLE) };
      if (run.ledger.asked) return { ledger: l, out: refused(OVER_CAP) };
      return { ledger: { ...l, asked: true }, out: { run, earlier: run.ledger.results } };
    });
    if (claimed === STALE || "output" in claimed) return claimed;
    const { run, earlier } = claimed;
    // The in-site tool itself, outside any transaction: `not_now` after an earlier result, else the errands' answer as it shows it — with
    // who is who, and when a spent day starts again on the owner's own clock (whom this run answers: only the owner's run may ask).
    const errands = this.deps.ask ? { ...errandsNotBuilt, ask: this.deps.ask } : undefined;
    // The call is counted already (its claim): a failure here answers UNUSABLE without counting it again.
    let output: Record<string, unknown>;
    try {
      const timeZone = await personZone(this.deps.db, run.ownerId);
      const scope = { id: run.runId, agentId: run.agentId, ownerId: run.ownerId, conversationId: run.conversationId, roundsWithResults: earlier, timeZone } as RunScope;
      output = (await runAskAgent({ db: this.deps.db, errands, siteTimezone: this.deps.siteTimezone ?? UNKNOWN_ZONE, now: this.now }, scope)).output as Record<string, unknown>;
    } catch {
      this.failed(run, ASK_AGENT);
      output = refused(UNUSABLE).output;
    }
    // The ask took time: its answer (whom it asked, the owner's handles) is released only to a run its token is still accepted for.
    if ((await fenceRun(this.deps.db, raw, this.now)) === null) return STALE;
    return { output };
  }
}
