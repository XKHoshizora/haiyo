/**
 * THE MCP SHIM (wiring 2026-12-08 §3): the local stdio MCP server the product's launch names (`--mcp-config`, the only server). Started by
 * the product as this program with `--mcp-shim <relay address>` (self.ts `SHIM_ARGS`), it passes every MCP message it reads on stdin (one
 * JSON-RPC message a line) to the connector's relay of this run (relay.ts), and writes every answer to stdout. It holds NO token: the relay,
 * in the connector's memory, adds it when it forwards to the site's `/api/mcp/run`. It writes no file and logs nothing. It ends when stdin
 * ends or the relay closes (the run ended).
 */
import net from "node:net";

export function shim(address: string | undefined): void {
  if (address === undefined) process.exit(2);
  const relay = net.connect(address);
  relay.setEncoding("utf8");
  relay.on("error", () => process.exit(1));
  relay.on("close", () => process.exit(0));
  relay.on("data", (chunk: string) => process.stdout.write(chunk));
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => relay.write(chunk));
  process.stdin.on("end", () => relay.end());
}
