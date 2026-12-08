import type { FastifyInstance, FastifyRequest } from "fastify";
import { isIP } from "node:net";
import { AppError } from "./errors.ts";

/**
 * The client's address: what every address-keyed rate limit counts (and what the request log shows).
 *
 * With `CLIENT_IP_HEADER` set (behind a proxy that writes that header, replacing whatever the client sent;
 * Railway: `x-real-ip`) it is that header's value when it is exactly one address. Otherwise — no header, an
 * empty one, several values, anything that is not an address, or no header configured — it is Fastify's
 * `req.ip`: the socket's address, or, when the connection comes from a proxy listed in `TRUST_PROXY`, the
 * right-most X-Forwarded-For entry no listed proxy wrote. A header nobody configured is never read, so a
 * client cannot choose its own key.
 *
 * A configured header that arrives without a usable value is a sign of a misconfigured proxy (every client
 * would then share the proxy's socket address and one budget): that is logged as a warning, once per
 * process, naming the header.
 */
export function clientIp(req: FastifyRequest): string {
  const header = req.server.deps.config.clientIpHeader;
  if (header !== undefined) {
    const value = req.headers[header];
    if (typeof value === "string") {
      const address = value.trim();
      if (isIP(address) !== 0) return address.toLowerCase();
    }
    if (!warnedAboutHeader) {
      warnedAboutHeader = true;
      req.log.warn(
        `CLIENT_IP_HEADER is set to "${header}" but a request arrived without a valid client address in it; ` +
          "falling back to the socket address. Check that the proxy sets this header (this warning appears once).",
      );
    }
  }
  return req.ip;
}

let warnedAboutHeader = false;

/** For tests: lets the once-per-process warning of `clientIp` be seen again. */
export function resetClientIpWarning(): void {
  warnedAboutHeader = false;
}

/**
 * The key every address-keyed limit counts by: `clientIp`, except that an IPv6 address counts as its /64 (`2001:db8:1:2::/64`) and an
 * IPv4 address written as IPv6 (`::ffff:192.0.2.1`, what a dual-stack socket reports for an IPv4 client) as that IPv4 address. A /64 is
 * one network's (RFC 7421: the unit a home, an office or a phone is given), and whoever holds one can use any of its 2^64 addresses:
 * keyed by the full address, each would be a budget of its own. (@fastify/rate-limit's own default key is the /64 for the same reason.)
 * The log still shows the full address (`clientIp`).
 */
export function addressKey(req: FastifyRequest): string {
  return limitKeyOf(clientIp(req));
}

/** `addressKey` of an address (exported for tests). Anything that is not an IPv6 address is returned as it is. */
export function limitKeyOf(address: string): string {
  if (isIP(address) !== 6) return address;
  const groups = ipv6Groups(address.split("%")[0]!.toLowerCase());
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    // IPv4-mapped (::ffff:a.b.c.d): the IPv4 client itself.
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 address (`isIP` already said it is one; no zone). */
function ipv6Groups(address: string): number[] {
  let text = address;
  // A trailing dotted IPv4 part is the last two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::") as [string, string | undefined];
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  if (tail === undefined) return parse(head);
  const left = parse(head);
  const right = parse(tail);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * A count of FAILED attempts per key (an account) in a fixed window that starts with its first failure, for a limit that must not be
 * dodged by changing address and must not punish the owner for longer than the window. Kept in this process (the service is one
 * instance), and never evicted while its window runs: a key is forgotten when its window is over, so what it holds is bounded by the
 * failures of the last window — each of which cost a password hash, so a flood of made-up keys is bounded by the CPU, not by a cache
 * size an attacker could push the real key out of.
 *
 * An attempt is counted BEFORE it is made (`count`), so attempts sent at once cannot all pass before any has failed, and given back
 * (`forgive`) when it turns out not to have failed. A success `clear`s the key. A proof that the key's owner is back (a password
 * reset: the mailbox) gives it a `rest`: until its next success or the window's length, whichever is first, nothing is counted and
 * nothing locks — so whoever keeps failing cannot lock the owner out again between the reset and the owner's sign-in with the new
 * password (the address counters still hold each guesser, and the password is minutes old).
 */
export interface FailureLock {
  /** When `key` may try again (ms since the epoch), while it has `max` failures (or attempts under way) in its window; else null. */
  lockedUntil(key: string, now?: number): number | null;
  /** Counts one attempt of `key` as failed; the returned `forgive` takes it back (once; nothing if the window has ended since). */
  count(key: string, now?: number): () => void;
  /** Forgets `key`'s failures, and ends its rest. */
  clear(key: string): void;
  /** Forgets `key`'s failures and counts none until its next `clear` or `windowMs` from now, whichever is first. */
  rest(key: string, now?: number): void;
}

export function failureLock(max: number, windowMs: number): FailureLock {
  // In insertion order, which is window-start order (a key is only ever added with the current time, after its old window was
  // dropped), so the windows that are over are always the first ones. The same holds for the rests (each lasts `windowMs`).
  const windows = new Map<string, { startedAt: number; failures: number }>();
  const rests = new Map<string, number>();
  const prune = (now: number) => {
    for (const [key, w] of windows) {
      if (w.startedAt + windowMs > now) break;
      windows.delete(key);
    }
    for (const [key, until] of rests) {
      if (until > now) break;
      rests.delete(key);
    }
  };
  return {
    lockedUntil(key, now = Date.now()) {
      prune(now);
      if (rests.has(key)) return null;
      const w = windows.get(key);
      return w !== undefined && w.failures >= max ? w.startedAt + windowMs : null;
    },
    count(key, now = Date.now()) {
      prune(now);
      if (rests.has(key)) return () => {};
      let w = windows.get(key);
      if (w === undefined) {
        w = { startedAt: now, failures: 0 };
        windows.set(key, w);
      }
      w.failures++;
      const counted = w;
      let forgiven = false;
      return () => {
        if (forgiven || windows.get(key) !== counted) return;
        forgiven = true;
        // A key left with no failure is dropped at once: only failures (each a password hash) are kept for the window.
        if (--counted.failures === 0) windows.delete(key);
      };
    },
    clear(key) {
      windows.delete(key);
      rests.delete(key);
    },
    rest(key, now = Date.now()) {
      prune(now);
      windows.delete(key);
      rests.delete(key); // re-inserted last: the order stays the order of the rests' ends
      rests.set(key, now + windowMs);
    },
  };
}

/** Counts one request of `principalId`; throws 429 `rate_limited` when it is over the budget. */
export type PrincipalLimit = (req: FastifyRequest, principalId: string) => Promise<void>;

/**
 * A budget of `max × RATE_LIMIT_SCALE` requests per principal per `timeWindow`, shared by every route that
 * calls the returned function (each call of `perPrincipalLimit` is a budget of its own). Refused requests
 * count too.
 */
export function perPrincipalLimit(app: FastifyInstance, max: number, timeWindow = "1 minute"): PrincipalLimit {
  const principals = new WeakMap<FastifyRequest, string>();
  const limit = app.createRateLimit({
    max: Math.max(1, Math.round(max * app.deps.config.rateLimitScale)),
    timeWindow,
    keyGenerator: (req: FastifyRequest) => principals.get(req) ?? addressKey(req),
  });
  return async (req, principalId) => {
    principals.set(req, principalId);
    const result = await limit(req);
    if ("isExceeded" in result && result.isExceeded) throw new AppError(429, "rate_limited");
  };
}
