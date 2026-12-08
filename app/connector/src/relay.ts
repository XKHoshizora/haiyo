import { randomBytes } from "node:crypto";
import net from "node:net";
import { join } from "node:path";
import { MAX_FRAME } from "./protocol/frames.ts";

/**
 * THE RUN'S RELAY (wiring §3 "The MCP shim"): the connector's end of the MCP shim. The product starts the shim (mcp-shim.ts) from the MCP
 * config the launch wrote; the shim passes each MCP message, one JSON line, to this relay over a local socket of the run's own — a Windows
 * named pipe of a random name, elsewhere a Unix socket in the run's 0700 folder — and the relay POSTs it to the site's `/api/mcp/run` with
 * the run token. THE TOKEN STAYS IN THIS PROCESS'S MEMORY: no file, no argv, no environment of any process holds it — the shim never has
 * it. Closed with the run: after that no message reaches the site.
 *
 * A message is at most `MAX_FRAME` (1 MiB, the protocol's frame); a longer line is refused, never cut. Nothing is logged.
 */
export interface Relay {
  /** What the shim connects to (named in the MCP config: no secret). */
  address: string;
  close(): Promise<void>;
}

const rpcError = (id: unknown, code: number, message: string): string => `${JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } })}\n`;
const idOf = (line: string): unknown => {
  try {
    const m = JSON.parse(line) as { id?: unknown };
    return typeof m === "object" && m !== null ? m.id : undefined;
  } catch {
    return undefined;
  }
};

export async function openRelay(o: { dir: string; url: string; token: string }): Promise<Relay> {
  let token: string | null = o.token;
  const address = process.platform === "win32" ? `\\\\.\\pipe\\haiyo-${randomBytes(16).toString("hex")}` : join(o.dir, "r.sock");
  const sockets = new Set<net.Socket>();
  const inflight = new Set<AbortController>();

  async function forward(line: string, out: net.Socket): Promise<void> {
    const id = idOf(line);
    if (token === null) {
      if (id !== undefined) out.write(rpcError(id, -32001, "closed"));
      return;
    }
    const abort = new AbortController();
    inflight.add(abort);
    try {
      const res = await fetch(o.url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: line,
        signal: abort.signal,
      });
      const text = await res.text();
      if (id === undefined || text.trim() === "") return;
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        return void out.write(rpcError(id, -32603, "unreadable answer"));
      }
      out.write(`${JSON.stringify(answer)}\n`);
    } catch {
      if (id !== undefined && !out.destroyed) out.write(rpcError(id, -32603, "unreachable"));
    } finally {
      inflight.delete(abort);
    }
  }

  const server = net.createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => {});
    let buf = "";
    s.setEncoding("utf8");
    s.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line !== "") void forward(line, s);
      }
      if (Buffer.byteLength(buf, "utf8") > MAX_FRAME) {
        buf = "";
        s.write(rpcError(null, -32600, "message too large"));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => resolve());
  });
  return {
    address,
    close: async () => {
      token = null;
      for (const a of inflight) a.abort();
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
