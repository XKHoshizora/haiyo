import { createHash, randomBytes } from "node:crypto";
import { maxHeaderSize } from "node:http";
import net from "node:net";
import tls from "node:tls";
import { MAX_FRAME } from "./frames.ts";

/**
 * A minimal RFC 6455 client over Node's own `net` / `tls` (no dependency). The connector needs control below a WebSocket library: drop the
 * connection without a close frame (the local cancel gives a dead socket up), stop reading (the E11 faults), never answer a close. A
 * message over `MAX_FRAME` (the protocol's 1 MiB) drops the connection: nothing larger is ever held in memory.
 */
export interface WsSocket {
  /** One text message; false when nothing was written (closed, or writing off). */
  send(text: string): boolean;
  /** A clean close: a close frame, then the peer's. */
  close(code?: number, reason?: string): void;
  /** The connection destroyed with no close frame. */
  drop(): void;
  /** Bytes are left unread (a stuck reader) until `resumeReading`. */
  stopReading(): void;
  resumeReading(): void;
  /** Off: nothing is written. */
  writing: boolean;
  /** Off: the peer's close frame is never answered (a half-open peer). */
  answerClose: boolean;
  onMessage(fn: (text: string) => void): void;
  /** Called once: `{code, clean}` (1006 unclean). */
  onClose(fn: (c: { code: number; clean: boolean }) => void): void;
}
export type OpenSocket = (url: string, protocol: string) => Promise<WsSocket>;

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const openSocket: OpenSocket = (url, protocol) => {
  const u = new URL(url);
  const secure = u.protocol === "wss:";
  if (!secure && u.protocol !== "ws:") return Promise.reject(new Error("websocket: not a ws: or wss: address"));
  const port = Number(u.port || (secure ? 443 : 80));
  const key = randomBytes(16).toString("base64");
  const raw = secure ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect({ host: u.hostname, port });
  raw.setNoDelay(true);

  let buffer = Buffer.alloc(0);
  let upgraded = false;
  let closedOnce = false;
  let closeSent = false;
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  const onMessage = new Set<(t: string) => void>();
  const inbox: string[] = [];
  const onClose = new Set<(c: { code: number; clean: boolean }) => void>();

  const sock: WsSocket & { reading: boolean } = {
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
      for (const text of inbox.splice(0)) fn(text);
    },
    onClose: (fn) => {
      onClose.add(fn);
      // (EXT-27) A close that came before anyone listened — with the upgrade itself, in the same packet (the site's 1013 while its switch
      // is off) — is told to the listener too, on the next microtask: a socket's close is never lost to the order of setup.
      if (ended !== null) {
        const c = ended;
        queueMicrotask(() => fn(c));
      }
    },
  };

  let ended: { code: number; clean: boolean } | null = null;
  const finish = (code: number, clean: boolean): void => {
    if (closedOnce) return;
    closedOnce = true;
    ended = { code, clean };
    for (const fn of onClose) fn({ code, clean });
  };

  function pump(): void {
    while (sock.reading && !closedOnce) {
      if (buffer.length < 2) return;
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      let len = b1 & 0x7f;
      let at = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        len = big > BigInt(MAX_FRAME) ? MAX_FRAME + 1 : Number(big);
        at = 10;
      }
      if (len > MAX_FRAME || fragmentBytes + len > MAX_FRAME) return void raw.destroy();
      const masked = (b1 & 0x80) !== 0;
      if (masked) at += 4;
      if (buffer.length < at + len) return;
      let payload = buffer.subarray(at, at + len);
      if (masked) {
        const mask = buffer.subarray(at - 4, at);
        payload = Buffer.from(payload.map((x, i) => x ^ mask[i % 4]!));
      }
      buffer = buffer.subarray(at + len);
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      if (op === 0x9) {
        if (sock.writing && !raw.destroyed) raw.write(frame(0xa, payload));
      } else if (op === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (!sock.answerClose) continue;
        if (!closeSent && sock.writing && !raw.destroyed) {
          closeSent = true;
          const echo = Buffer.alloc(2);
          echo.writeUInt16BE(code === 1005 ? 1000 : code, 0);
          raw.write(frame(0x8, echo));
        }
        finish(code, true);
        raw.end();
        return;
      } else if (op === 0x1 || op === 0x0 || op === 0x2) {
        fragments.push(payload);
        fragmentBytes += payload.length;
        if (fin) {
          const text = Buffer.concat(fragments).toString("utf8");
          fragments = [];
          fragmentBytes = 0;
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
      finish(1006, false);
    });
    raw.once(secure ? "secureConnect" : "connect", () => {
      raw.write(
        [
          `GET ${u.pathname}${u.search} HTTP/1.1`,
          `Host: ${u.host}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Protocol: ${protocol}`,
          "",
          "",
        ].join("\r\n"),
      );
    });
    raw.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) {
          // A head longer than Node's own HTTP limit (`http.maxHeaderSize`) is no server's answer.
          if (buffer.length > maxHeaderSize) raw.destroy();
          return;
        }
        const head = buffer.subarray(0, end).toString("latin1").split("\r\n");
        buffer = buffer.subarray(end + 4);
        const field = (name: string): string | null => {
          const line = head.find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
          return line ? line.slice(line.indexOf(":") + 1).trim() : null;
        };
        const accept = createHash("sha1").update(key + GUID).digest("base64");
        if (!(head[0] ?? "").startsWith("HTTP/1.1 101") || field("Sec-WebSocket-Accept") !== accept || field("Sec-WebSocket-Protocol") !== protocol) {
          raw.destroy();
          return reject(new Error("websocket: upgrade refused"));
        }
        upgraded = true;
        resolve(sock);
      }
      pump();
    });
  });
};

/** One client frame: FIN set, masked (RFC 6455 §5.3). */
function frame(op: number, payload: Buffer): Buffer {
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
  const body = Buffer.from(payload.map((x, i) => x ^ mask[i % 4]!));
  return Buffer.concat([head, mask, body]);
}
