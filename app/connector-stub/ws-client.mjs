// E11 stub (design 2026-12-01 revision 4, §10.1 E11): a minimal RFC 6455 client over Node's own `net` / `tls`.
//
// Why not `ws` or Node's global WebSocket: E11's faults need control below a WebSocket library — drop the TCP
// connection without a close frame, stop reading while the connection stays up, never answer the peer's close frame
// (a half-open socket). A library hides all three. Node only; nothing is logged.

import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Opens `url` (ws: or wss:) with subprotocol `protocol`. Resolves once the server answered 101 with the right accept
 * key and this subprotocol; rejects otherwise.
 *
 * The socket returned:
 *  - `send(text)`: one masked text frame (nothing while `writing` is off).
 *  - `close(code, reason)`: a clean close (a close frame, then the peer's).
 *  - `drop()`: the TCP connection destroyed with no close frame (the network gone, a crash).
 *  - `reading` (on/off): off = bytes are left in the kernel and nothing is handled (a frozen or stuck reader).
 *  - `answerClose` (default on): off = the peer's close frame is never answered (a half-open peer).
 *  - `onMessage(fn)`, `onClose(fn)`: `fn(text)`; `fn({ code, reason, clean })`, called once.
 */
export function openSocket(url, protocol, { headers = {} } = {}) {
  const u = new URL(url);
  const secure = u.protocol === "wss:";
  const port = Number(u.port || (secure ? 443 : 80));
  const key = randomBytes(16).toString("base64");
  const raw = secure ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect({ host: u.hostname, port });
  raw.setNoDelay(true);

  let buffer = Buffer.alloc(0);
  let upgraded = false;
  let closedOnce = false;
  let fragments = [];
  let closeSent = false;
  const onMessage = new Set();
  const inbox = [];
  const onClose = new Set();

  const sock = {
    reading: true,
    writing: true,
    answerClose: true,
    send(text) {
      if (!sock.writing || raw.destroyed || closeSent) return false;
      raw.write(frame(0x1, Buffer.from(text, "utf8")));
      return true;
    },
    close(code = 1000, reason = "") {
      if (raw.destroyed || closeSent) return;
      closeSent = true;
      const r = Buffer.from(reason, "utf8");
      const body = Buffer.alloc(2 + r.length);
      body.writeUInt16BE(code, 0);
      r.copy(body, 2);
      raw.write(frame(0x8, body));
    },
    drop() {
      raw.destroy();
    },
    stopReading() {
      sock.reading = false;
      raw.pause();
    },
    resumeReading() {
      sock.reading = true;
      raw.resume();
      queueMicrotask(pump);
    },
    onMessage(fn) {
      onMessage.add(fn);
      // A frame that came with the 101 (the server's first, e.g. `hello`) waited for its listener.
      for (const text of inbox.splice(0)) fn(text);
    },
    onClose: (fn) => void onClose.add(fn),
    get open() {
      return upgraded && !raw.destroyed && !closedOnce;
    },
  };

  const finish = (code, reason, clean) => {
    if (closedOnce) return;
    closedOnce = true;
    for (const fn of onClose) fn({ code, reason, clean });
  };

  function pump() {
    while (sock.reading && !closedOnce) {
      if (buffer.length < 2) return;
      const b0 = buffer[0];
      const b1 = buffer[1];
      let len = b1 & 0x7f;
      let at = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        at = 10;
      }
      const masked = (b1 & 0x80) !== 0;
      if (masked) at += 4;
      if (buffer.length < at + len) return;
      let payload = buffer.subarray(at, at + len);
      if (masked) {
        const mask = buffer.subarray(at - 4, at);
        payload = Buffer.from(payload.map((x, i) => x ^ mask[i % 4]));
      }
      buffer = buffer.subarray(at + len);
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      if (op === 0x9) {
        if (sock.writing && !raw.destroyed) raw.write(frame(0xa, payload));
      } else if (op === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        if (!sock.answerClose) {
          // A half-open peer: the close frame is never answered; the server waits, then destroys the connection.
          continue;
        }
        if (!closeSent && sock.writing && !raw.destroyed) {
          closeSent = true;
          const echo = Buffer.alloc(2);
          echo.writeUInt16BE(code === 1005 ? 1000 : code, 0);
          raw.write(frame(0x8, echo));
        }
        finish(code, reason, true);
        raw.end();
        return;
      } else if (op === 0x1 || op === 0x0 || op === 0x2) {
        fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(fragments).toString("utf8");
          fragments = [];
          if (onMessage.size === 0) inbox.push(text);
          for (const fn of onMessage) fn(text);
        }
      }
    }
  }

  return new Promise((resolve, reject) => {
    raw.on("error", () => {});
    raw.on("close", () => {
      if (!upgraded) reject(new Error("websocket: connection closed before the upgrade"));
      finish(1006, "", false);
    });
    raw.once(secure ? "secureConnect" : "connect", () => {
      const lines = [
        `GET ${u.pathname}${u.search} HTTP/1.1`,
        `Host: ${u.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Protocol: ${protocol}`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      raw.write(lines.join("\r\n"));
    });
    raw.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString("latin1").split("\r\n");
        buffer = buffer.subarray(end + 4);
        const status = head[0] ?? "";
        const field = (name) => {
          const line = head.find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
          return line ? line.slice(line.indexOf(":") + 1).trim() : null;
        };
        const accept = createHash("sha1").update(key + GUID).digest("base64");
        if (!status.startsWith("HTTP/1.1 101") || field("Sec-WebSocket-Accept") !== accept || field("Sec-WebSocket-Protocol") !== protocol) {
          raw.destroy();
          return reject(new Error(`websocket: upgrade refused (${status.split(" ")[1] ?? "?"})`));
        }
        upgraded = true;
        resolve(sock);
      }
      pump();
    });
  });
}

/** One client frame: FIN set, masked (RFC 6455 §5.3). */
function frame(op, payload) {
  const mask = randomBytes(4);
  const len = payload.length;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | op;
  if (len < 126) head[1] = 0x80 | len;
  else if (len < 65536) {
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.from(payload.map((x, i) => x ^ mask[i % 4]));
  return Buffer.concat([head, mask, body]);
}
