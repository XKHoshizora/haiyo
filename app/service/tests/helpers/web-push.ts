import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { guardedFetch } from "../../src/providers/guard.ts";
import { createSlots } from "../../src/slots.ts";

/** One request a push service received. */
export interface PushServiceRequest {
  /** The address it was sent to, as the sender wrote it. */
  address: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
/** How it answers one: a status, a redirect to an address, a connection broken without an answer (`reset`), or nothing at all (`hang`). */
export type PushServiceAnswer = { status: number; location?: string } | "reset" | "hang";

export interface FakePushService {
  requests: PushServiceRequest[];
  /** What a sender is given in place of its own: every request to a push service arrives here, through the same guard. */
  fetch: typeof fetch;
  /** The next answers, in order; once used up, every request is answered 201. */
  answer(...answers: PushServiceAnswer[]): void;
  waitFor(n: number, timeoutMs?: number): Promise<void>;
  reset(): void;
  close(): Promise<void>;
}

/** A scripted stand-in for the browsers' push services (no network: a local HTTP server on 127.0.0.1), whichever address is asked. */
export async function fakePushService(o: { timeoutMs?: number } = {}): Promise<FakePushService> {
  const requests: PushServiceRequest[] = [];
  const script: PushServiceAnswer[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push({ address: `https:/${req.url}`, headers: req.headers, body: Buffer.concat(chunks) });
      const next = script.shift() ?? { status: 201 };
      if (next === "reset") return void res.socket?.destroy();
      if (next === "hang") return;
      res.writeHead(next.status, next.location === undefined ? {} : { location: next.location });
      res.end(next.status < 300 ? undefined : "why it refused");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const guarded = guardedFetch({ calls: createSlots(Infinity), maxResponseBytes: 64 * 1024, timeoutMs: o.timeoutMs ?? 2000, allowInsecureLocal: true });
  return {
    requests,
    fetch: ((input: string, init?: RequestInit) => guarded(input.replace(/^https:\//, `http://127.0.0.1:${port}`), init)) as typeof fetch,
    answer: (...answers) => void script.push(...answers),
    async waitFor(n, timeoutMs = 5000) {
      const until = Date.now() + timeoutMs;
      while (requests.length < n) {
        if (Date.now() > until) throw new Error(`fake push service: ${requests.length} requests of ${n}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    },
    reset() {
      requests.length = 0;
      script.length = 0;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** What a browser that took a subscription holds: what it hands the site (`endpoint`, `keys`), and how it opens what is sent to it (RFC 8291 §4, the receiver's side). */
export interface TestBrowser {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  open(body: Buffer): string;
}
export function testBrowser(endpoint = `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString("hex")}`): TestBrowser {
  const own = createECDH("prime256v1");
  own.generateKeys();
  const auth = randomBytes(16);
  return {
    endpoint,
    keys: { p256dh: own.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    open(body) {
      const [salt, size, sender, sealed] = [body.subarray(0, 16), body.readUInt32BE(16), body.subarray(21, 21 + body[20]!), body.subarray(21 + body[20]!)];
      if (sealed.length > size) throw new Error("more than one record");
      const secret = Buffer.from(hkdfSync("sha256", own.computeSecret(sender), auth, Buffer.concat([Buffer.from("WebPush: info\0"), own.getPublicKey(), sender]), 32));
      const piece = (info: string, bytes: number) => Buffer.from(hkdfSync("sha256", secret, salt, `Content-Encoding: ${info}\0`, bytes));
      const open = createDecipheriv("aes-128-gcm", piece("aes128gcm", 16), piece("nonce", 12));
      open.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
      const end = plain.lastIndexOf(2);
      if (end < 0 || plain.subarray(end + 1).some((b) => b !== 0)) throw new Error("no end of the last record");
      return plain.subarray(0, end).toString("utf8");
    },
  };
}

/** A request's `Authorization` (RFC 8292): its claims, the key it names, and whether that key signed it. */
export function vapidIn(headers: http.IncomingHttpHeaders): { claims: { aud: string; exp: number; sub: string }; key: string; jwt: string; valid: boolean } {
  const [, jwt, key] = /^vapid t=([\w.-]+), ?k=([\w-]+)$/.exec(String(headers.authorization)) ?? [];
  const [head, claims, signature] = jwt!.split(".") as [string, string, string];
  const point = Buffer.from(key!, "base64url");
  const signer = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
  return {
    claims: JSON.parse(Buffer.from(claims, "base64url").toString()),
    key: key!,
    jwt: jwt!,
    valid: verify("sha256", Buffer.from(`${head}.${claims}`), { key: signer, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")) && JSON.parse(Buffer.from(head, "base64url").toString()).alg === "ES256",
  };
}
