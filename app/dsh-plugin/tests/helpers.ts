// Stand-ins for the plugin's tests: an envelope, a run endpoint of the site on this computer (node:http), a scripted model with the
// main-thread bridge's shape, a socket of the site. Nothing here reaches a network beyond 127.0.0.1, nor DSH, nor a real product.
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Envelope, RunMcp } from "../../connector/src/protocol/frames.ts";
import type { WsSocket } from "../../connector/src/protocol/ws.ts";
import type { RunInput } from "../../connector/src/products/product.ts";
import type { ModelReply, ModelRequest } from "../src/protocol.ts";
import type { Clock } from "../src/supervisor.ts";

export const TOKEN = "hy-run-token-THIS-MUST-NEVER-BE-WRITTEN-0123456789";

export const envelope = (over: Partial<Envelope> = {}): Envelope => ({
  header: { mark: null, place: "own" },
  system: "SYSTEM-TEXT persona and notes",
  history: [
    { role: "user", parts: [{ type: "text", text: "OWNER-1 hello" }] },
    { role: "assistant", parts: [{ type: "text", text: "AGENT-1 hi" }] },
  ],
  new: null,
  asked: [{ place: 2, parts: [{ type: "text", text: "OWNER-2 how are you" }] }],
  refs: [],
  ...over,
});

export const runInput = (site: string, over: Partial<RunInput> = {}, mcp: Partial<RunMcp> = {}): RunInput => ({
  offerId: "00000000-0000-4000-8000-000000000001",
  runId: "00000000-0000-4000-8000-000000000002",
  attempt: 1,
  envelope: envelope(),
  mcp: { url: `${site}/api/mcp/run`, token: TOKEN, tools: ["read_more", "read_attachment"], ...mcp },
  billing: "subscription",
  ...over,
});

export function tempDir(prefix = "hy-dsh-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** What the run endpoint was asked: the bearer, and the JSON-RPC method and params. */
export interface SiteCall {
  auth: string | undefined;
  method: string;
  params: Record<string, unknown>;
}
export type SiteAnswer = { status?: number; body?: unknown };

/** The site's run endpoint on 127.0.0.1: `answer` makes each reply (default: the three tools, and a text per call). */
export async function runEndpoint(answer?: (c: SiteCall) => SiteAnswer | Promise<SiteAnswer>): Promise<{ origin: string; calls: SiteCall[]; close(): Promise<void> }> {
  const calls: SiteCall[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (body += c));
    req.on("end", async () => {
      const rpc = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown> };
      const call: SiteCall = { auth: req.headers.authorization, method: rpc.method, params: rpc.params };
      calls.push(call);
      const a = answer ? await answer(call) : defaultAnswer(call);
      res.writeHead(a.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(a.body ?? { jsonrpc: "2.0", id: rpc.id, result: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export const TOOLS = [
  { name: "read_more", description: "读更早的内容。", inputSchema: { type: "object", properties: { before: { type: "integer" } } } },
  { name: "read_attachment", description: "读附件。", inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] } },
  { name: "ask_agent", description: "问别的 Agent。", inputSchema: { type: "object" } },
];

export function defaultAnswer(c: SiteCall): SiteAnswer {
  if (c.method === "tools/list") return { body: { jsonrpc: "2.0", id: 1, result: { tools: TOOLS } } };
  if (c.method === "tools/call") return { body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: `EARLIER-PART for ${String(c.params.name)}` }] } } };
  return { body: { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } } };
}

/** A model with the bridge's shape, answering each request in turn from `script` (the last repeats); every request kept. */
export function scriptedModel(script: Array<ModelReply | ((r: ModelRequest, signal: AbortSignal) => Promise<ModelReply>)>) {
  const requests: ModelRequest[] = [];
  const signals: AbortSignal[] = [];
  const model = async (request: ModelRequest, signal: AbortSignal): Promise<ModelReply> => {
    requests.push(structuredClone(request));
    signals.push(signal);
    const step = script[Math.min(requests.length - 1, script.length - 1)]!;
    return typeof step === "function" ? step(request, signal) : step;
  };
  return { model, requests, signals };
}

export const says = (text: string): ModelReply => ({ finish: "stop", blocks: [{ type: "text", text }], usage: { inputTokens: 10, outputTokens: 2 } });
export const calls = (name: string, args: unknown, id = "call-1"): ModelReply => ({
  finish: "tool-calls",
  blocks: [
    { type: "text", text: "let me look" },
    { type: "tool-call", id, name, arguments: JSON.stringify(args) },
  ],
  replayState: { response: { id: "resp-1" }, blocks: [{}, { sig: "x" }] },
});
/** A model call that waits until its signal aborts, then answers as DSH does: an `aborted` finish. */
export const hangs = (_r: ModelRequest, signal: AbortSignal): Promise<ModelReply> =>
  new Promise((resolve) => signal.addEventListener("abort", () => resolve({ finish: "aborted", failure: { code: "ABORTED" }, blocks: [] }), { once: true }));

/** A socket of the site: frames the client sent (parsed), and `deliver` to send it one. */
export function fakeSocket() {
  const sent: Array<Record<string, unknown>> = [];
  let onMessage: ((t: string) => void) | null = null;
  let onClose: ((c: { code: number; clean: boolean }) => void) | null = null;
  const socket: WsSocket = {
    writing: true,
    answerClose: true,
    send: (text) => (sent.push(JSON.parse(text) as Record<string, unknown>), true),
    close: () => onClose?.({ code: 1000, clean: true }),
    drop: () => onClose?.({ code: 1006, clean: false }),
    stopReading: () => {},
    resumeReading: () => {},
    onMessage: (fn) => void (onMessage = fn),
    onClose: (fn) => void (onClose = fn),
  };
  return { socket, sent, deliver: (frame: unknown) => onMessage?.(JSON.stringify(frame)), close: (code: number) => onClose?.({ code, clean: true }) };
}

/** A clock the test moves: `advance(ms)` runs every timer due by then, in order, as if that long went by. */
export class FakeClock implements Clock {
  t = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers.delete(h as number);
  }
  /** How many timers are set now. */
  get pending(): number {
    return this.timers.size;
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      this.timers.delete(due[0]);
      this.t = due[1].at;
      due[1].fn();
    }
    this.t = end;
  }
}

export async function until(pred: () => boolean, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
