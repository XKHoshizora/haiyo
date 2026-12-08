// EXT-27, the connector's end: a close that comes WITH the upgrade (the site's 1013 while its switch is off, in the same packet as the 101)
// is not lost — whoever listens for the close after the socket is handed over still hears it — and a first socket that never says `hello`
// or `ready` is given up and replaced, as a silent later one is.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { openSocket } from "../src/protocol/ws.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** A site that answers the upgrade and closes 1013 in the SAME write. */
async function closingAtOnce(): Promise<{ url: string; close(): void }> {
  const server = net.createServer((sock) => {
    let head = "";
    sock.on("data", (c) => {
      head += c.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      const key = /Sec-WebSocket-Key: (\S+)/i.exec(head)![1]!;
      const protocol = /Sec-WebSocket-Protocol: (\S+)/i.exec(head)![1]!;
      const accept = createHash("sha1").update(key + GUID).digest("base64");
      const upgrade = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`;
      const close = Buffer.from([0x88, 0x02, 0x03, 0xf5]); // close, 1013
      sock.write(Buffer.concat([Buffer.from(upgrade, "latin1"), close]));
      sock.on("error", () => {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/connector/ws`, close: () => server.close() };
}

describe("a close during the socket's setup (EXT-27)", () => {
  it("a close that came with the upgrade is still heard by a listener added after the socket was handed over", async () => {
    const site = await closingAtOnce();
    try {
      const s = await openSocket(site.url, "haiyo-connector.1");
      const heard = await new Promise<{ code: number; clean: boolean } | null>((resolve) => {
        s.onClose((c) => resolve(c));
        setTimeout(() => resolve(null), 2_000);
      });
      assert.deepEqual(heard, { code: 1013, clean: true });
    } finally {
      site.close();
    }
  });
});
