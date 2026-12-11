import { isRecord, type ToolSchema } from "./protocol.ts";

/**
 * THE SITE'S RUN TOOLS (app/service/src/mcp/server.ts, `/api/mcp/run`): one JSON-RPC request a POST with the run's token as a bearer —
 * `tools/list`, `tools/call` — answered JSON; a token the site no longer accepts is 401 (`stale`). The token is held here, in the
 * worker's memory, and sent only to `url`, which the product has checked is on the paired site's origin. Nothing is logged.
 */

/** A tool's answer as the model is given it: its text, and whether it is a refusal. */
export interface ToolAnswer {
  text: string;
  isError: boolean;
}

/** What a request came to: an answer, the run no longer the token's (`stale`), or nothing usable (`failed`). */
type Rpc = { status: "ok"; result: unknown } | { status: "stale" } | { status: "failed" };

/** The site's own words for a request it cannot run (agents/runtime/loop.ts `UNUSABLE`), as a refusal's text. */
export const UNUSABLE_TEXT = JSON.stringify({ error: "这个请求无法执行。" });

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

export class RunSite {
  private seq = 0;
  private readonly url: string;
  private readonly token: string;
  private readonly fetchFn: FetchLike;
  private readonly signal: AbortSignal;
  constructor(url: string, token: string, fetchFn: FetchLike, signal: AbortSignal) {
    this.url = url;
    this.token = token;
    this.fetchFn = fetchFn;
    this.signal = signal;
  }

  /** The schemas of the offered tools, exactly those named in `offered` (in the site's order); `stale`; or null when unreadable. */
  async list(offered: readonly string[]): Promise<ToolSchema[] | "stale" | null> {
    if (offered.length === 0) return [];
    const r = await this.rpc("tools/list", {});
    if (r.status === "stale") return "stale";
    if (r.status !== "ok" || !isRecord(r.result) || !Array.isArray(r.result.tools)) return null;
    const want = new Set(offered);
    const out: ToolSchema[] = [];
    for (const t of r.result.tools) {
      if (!isRecord(t) || typeof t.name !== "string" || !want.has(t.name) || out.some((o) => o.name === t.name)) continue;
      out.push({
        name: t.name,
        description: typeof t.description === "string" ? t.description : "",
        parameters: isRecord(t.inputSchema) ? t.inputSchema : { type: "object", properties: {} },
      });
    }
    return out;
  }

  /** Calls tool `name` with `args`: its answer as text (a part that is not text named in brackets, never its bytes), or `stale`. */
  async call(name: string, args: Record<string, unknown>): Promise<ToolAnswer | "stale"> {
    const r = await this.rpc("tools/call", { name, arguments: args });
    if (r.status === "stale") return "stale";
    if (r.status !== "ok" || !isRecord(r.result)) return { text: UNUSABLE_TEXT, isError: true };
    const content = Array.isArray(r.result.content) ? r.result.content : [];
    const text = content.map(partText).filter((s) => s !== "").join("\n");
    return { text: text === "" ? UNUSABLE_TEXT : text, isError: r.result.isError === true };
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<Rpc> {
    if (this.signal.aborted) return { status: "failed" };
    this.seq += 1;
    try {
      const res = await this.fetchFn(this.url, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.seq, method, params }),
        signal: this.signal,
      });
      if (res.status === 401) return { status: "stale" };
      if (res.status !== 200) return { status: "failed" };
      const body: unknown = JSON.parse(await res.text());
      if (!isRecord(body)) return { status: "failed" };
      if (isRecord(body.error)) return body.error.code === -32001 ? { status: "stale" } : { status: "failed" };
      return { status: "ok", result: body.result };
    } catch {
      return { status: "failed" };
    }
  }
}

/** One part of a tool's answer as text: its text; an image, a file or anything else only by a short name in brackets. */
function partText(p: unknown): string {
  if (!isRecord(p)) return "";
  if (p.type === "text") return typeof p.text === "string" ? p.text : "";
  if (p.type === "image") return "〔图片〕";
  if (p.type === "resource" || p.type === "resource_link") return "〔文件〕";
  return "〔内容〕";
}
