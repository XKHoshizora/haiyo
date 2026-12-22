import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import http2 from "node:http2";
import type { ApnsCredential } from "./credential.ts";
import type { PushEnv } from "./devices.ts";

/**
 * Apple's push servers (developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns): a
 * development build's tokens are the sandbox's. Not configuration: tests point a client at a local server instead.
 */
export const APNS_ORIGINS: Readonly<Record<PushEnv, string>> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

/**
 * How long one provider token is used (establishing-a-token-based-connection-to-apns: "Refresh your token no more than once
 * every 20 minutes and no less than once every 60 minutes"): 50 minutes, and never anew under 20 — not even when APNs says
 * it expired (a clock that is off would otherwise have it refuse every push for `TooManyProviderTokenUpdates`).
 */
export const TOKEN_LIFETIME_MS = 50 * 60_000;
export const TOKEN_MIN_AGE_MS = 20 * 60_000;
/**
 * THE RULE OF A PAUSE: a pause is never wider than what the failing request proves, so nothing a signed-in person can
 * choose — the token they register, the `env` (and so the APNs host) they register it for — can pause a push that would
 * have got through. A refusal of the key or the topic proves only that THAT HOST refuses it (a key may be limited to one
 * environment: `BadEnvironmentKeyIdInToken`), so it pauses that host; a refusal of a token pauses that token. Nothing
 * pauses every push. Apple's table (developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns,
 * read 2026-11-23), every reason: what it is here, what it pauses, and whether a person can provoke it — "own" meaning only
 * for their own token or a host they picked, where it pauses nothing that would have succeeded.
 *
 * | status | reason                       | here                         | pauses         | a person can provoke it |
 * |--------|------------------------------|------------------------------|----------------|--------------------------|
 * | 400    | BadCollapseId                | rejected                     | nothing        | no: the conversation's uuid, 36 bytes, or none |
 * | 400    | BadDeviceToken               | gone (device deleted)        | nothing        | own token only |
 * | 400    | BadExpirationDate            | rejected                     | nothing        | no: the server's clock |
 * | 400    | BadMessageId                 | rejected                     | nothing        | no: no `apns-id` is sent |
 * | 400    | BadPriority                  | rejected                     | nothing        | no: 10, or 5 for a badge-only push |
 * | 400    | BadTopic                     | topic                        | the host       | no (configuration); a picked host: own |
 * | 400    | DeviceTokenNotForTopic       | topic                        | the token      | own token only |
 * | 400    | DuplicateHeaders             | rejected                     | nothing        | no: headers are the server's |
 * | 400    | IdleTimeout                  | retried, new connection      | nothing        | no |
 * | 400    | InvalidPushType              | rejected                     | nothing        | no: fixed `alert` |
 * | 400    | MissingDeviceToken           | rejected                     | nothing        | no: a token is 32–100 hex bytes |
 * | 400    | MissingTopic                 | topic                        | the host       | no (configuration) |
 * | 400    | PayloadEmpty                 | rejected                     | nothing        | no: the payload is the server's |
 * | 400    | TopicDisallowed              | topic                        | the host       | no (configuration); a picked host: own |
 * | 403    | BadCertificate               | auth                         | the host       | no (no certificate is used) |
 * | 403    | BadCertificateEnvironment    | key_env                      | the host       | a picked host: own |
 * | 403    | ExpiredProviderToken         | renewed once; else auth      | the host       | no: the token's age |
 * | 403    | Forbidden                    | auth                         | the token      | unknown: no cause documented, so the token alone |
 * | 403    | InvalidProviderToken         | auth                         | the host       | a picked host: own |
 * | 403    | MissingProviderToken         | auth                         | the host       | no: always sent |
 * | 403    | UnrelatedKeyIdInToken        | retried, new connection      | nothing        | no: one key per connection |
 * | 403    | BadEnvironmentKeyIdInToken   | key_env                      | the host       | a picked host: own (sandbox for a production-only key) |
 * | 404    | BadPath                      | rejected                     | nothing        | no: the path is built from a checked token |
 * | 405    | MethodNotAllowed             | rejected                     | nothing        | no: always POST |
 * | 410    | ExpiredToken                 | gone (device deleted)        | nothing        | own token only |
 * | 410    | Unregistered                 | gone (device deleted)        | nothing        | own token only |
 * | 413    | PayloadTooLarge              | rejected                     | nothing        | no: the payload is fixed and small |
 * | 429    | TooManyProviderTokenUpdates  | token_rate                   | the host       | no: renewals are at most one per 20 minutes whatever is pushed (`TOKEN_MIN_AGE_MS`) |
 * | 429    | TooManyRequests              | retried                      | nothing        | own token only |
 * | 500    | InternalServerError          | retried                      | nothing        | no |
 * | 503    | ServiceUnavailable, Shutdown | retried, new connection      | nothing        | no |
 *
 * (`BadEnvironmentKeyInToken`, a spelling seen in the wild, is taken as `BadEnvironmentKeyIdInToken`.) A reason not in the
 * table is taken by its status: 410 gone, 403 auth (the token: nothing proves more), 429 retried, 5xx retried, any other
 * rejected. A host is paused only for a reason whose cause is the configuration alone (the key, the Team ID, the topic):
 * a refusal Apple gives no cause for could be the token's, and then a person's chosen token would pause everyone there.
 *
 * ONE CREDENTIAL AT A TIME, NUMBERED (docs/design/2026-12-09-admin-external-services.md, revision 5 §3): the signing key and its id
 * are read at each send (`ApnsOptions.credential`: the back office's pair, else the deployment's) and compared, by id and key text,
 * with the pair held — before the pause check and before the held token is reused. When the pair in effect changes (a 更换, a 清除),
 * its number goes up: the token is dropped, both hosts' connections are retired (their streams finish; new sends open new
 * connections), every pause is cleared — the hosts' and the tokens' —, and what Apple last said is forgotten. Every request carries its number; a refusal
 * that comes back for an older number changes nothing (that push is tried once more, at once, with the pair in effect). An identical
 * pair read again changes nothing.
 */
/** How long a host's (or a token's) pushes pause after a refusal of the configuration (THE RULE OF A PAUSE, above). */
export const CONFIGURATION_PAUSE_MS = 15 * 60_000;
/** At most this many tokens are remembered as paused (`DeviceTokenNotForTopic`); the oldest are forgotten first. */
const MAX_PAUSED_TOKENS = 10_000;
/** A push older than this is no news: APNs keeps it for a phone that is off at most this long (`apns-expiration`). */
const EXPIRY_S = 24 * 3600;
/** A connection idle this long is closed; the next push opens another ("Reuse a connection as long as possible"). */
const IDLE_CLOSE_MS = 60 * 60_000;
/** An error answer's body is a small JSON object; more than this is not read. */
const MAX_ANSWER_BYTES = 4096;

/**
 * Why a push was not delivered (the counters' classes: README "Push notifications"). The configuration's refusals — `auth`
 * (403: the key, its id, the Team ID), `key_env` (a key that does not cover this host's environment), `topic` (the bundle
 * id, or a token of another app), `token_rate` (`TooManyProviderTokenUpdates`) — start a pause of the host or the token
 * (THE RULE OF A PAUSE), during which a push there is `paused` without being sent. `no_key`: there is no pair to sign with at
 * the moment of the send (neither the back office's nor the deployment's) — nothing was sent.
 */
export type ApnsFailure = "throttled" | "server" | "network" | "timeout" | "auth" | "key_env" | "topic" | "token_rate" | "rejected" | "overloaded" | "closed" | "paused" | "no_key";

/** The failures that are the configuration's, not a phone's: each is said once per host to the operator (src/push/notify.ts). */
export const CONFIGURATION_FAILURES: ReadonlySet<ApnsFailure> = new Set(["auth", "key_env", "topic", "token_rate"]);

type Refusal = "auth" | "key_env" | "topic" | "token_rate";
/** What an answer other than 200 means (THE RULE OF A PAUSE's table). */
type Verdict =
  | { kind: "gone" }
  | { kind: "refused"; why: Refusal; scope: "host" | "token" }
  | { kind: "renew" }
  | { kind: "retry"; why: "throttled" | "server" | "network"; newConnection: boolean }
  | { kind: "rejected" };

const REJECTED: Verdict = { kind: "rejected" };
const GONE: Verdict = { kind: "gone" };
const refusedHost = (why: Refusal): Verdict => ({ kind: "refused", why, scope: "host" });
const retry = (why: "throttled" | "server" | "network", newConnection = false): Verdict => ({ kind: "retry", why, newConnection });

/** Apple's reasons, every one (the table above). */
const REASONS: Readonly<Record<string, Verdict>> = {
  BadCollapseId: REJECTED,
  BadDeviceToken: GONE,
  BadExpirationDate: REJECTED,
  BadMessageId: REJECTED,
  BadPriority: REJECTED,
  BadTopic: refusedHost("topic"),
  DeviceTokenNotForTopic: { kind: "refused", why: "topic", scope: "token" },
  DuplicateHeaders: REJECTED,
  IdleTimeout: retry("network", true),
  InvalidPushType: REJECTED,
  MissingDeviceToken: REJECTED,
  MissingTopic: refusedHost("topic"),
  PayloadEmpty: REJECTED,
  TopicDisallowed: refusedHost("topic"),
  BadCertificate: refusedHost("auth"),
  BadCertificateEnvironment: refusedHost("key_env"),
  ExpiredProviderToken: { kind: "renew" },
  Forbidden: { kind: "refused", why: "auth", scope: "token" },
  InvalidProviderToken: refusedHost("auth"),
  MissingProviderToken: refusedHost("auth"),
  UnrelatedKeyIdInToken: retry("network", true),
  BadEnvironmentKeyIdInToken: refusedHost("key_env"),
  BadEnvironmentKeyInToken: refusedHost("key_env"),
  BadPath: REJECTED,
  MethodNotAllowed: REJECTED,
  ExpiredToken: GONE,
  Unregistered: GONE,
  PayloadTooLarge: REJECTED,
  TooManyProviderTokenUpdates: refusedHost("token_rate"),
  TooManyRequests: retry("throttled"),
  InternalServerError: retry("server"),
  ServiceUnavailable: retry("server", true),
  Shutdown: retry("server", true),
};

/** The verdict on an answer: its reason when Apple documents it, else its status. */
function verdictOf(status: number, reason: string | null): Verdict {
  const known = reason === null ? undefined : REASONS[reason];
  if (known) return known;
  if (status === 410) return GONE;
  if (status === 403) return { kind: "refused", why: "auth", scope: "token" };
  if (status === 429) return retry("throttled");
  if (status >= 500) return retry("server", status === 503);
  return REJECTED;
}

/**
 * `gone`: APNs says the token is dead (410, 400 `BadDeviceToken`); the caller deletes the device. Nothing else is. `withdrawn`: the
 * payload's maker said there is nothing to send (null) — this attempt never went to APNs. `unanswered`: an attempt of it went out and no
 * answer came (a broken connection, a timeout), so that APNs may have taken it whatever became of the attempts after it.
 */
export type ApnsOutcome = { outcome: "sent" } | (({ outcome: "gone" } | { outcome: "withdrawn" } | { outcome: "failed"; why: ApnsFailure }) & { unanswered?: true });

export interface ApnsNotification {
  token: string;
  env: PushEnv;
  /** `apns-collapse-id` (at most 64 bytes): a later push with the same one replaces the earlier on the phone. None: no header. */
  collapseId?: string;
  /**
   * A badge-only push (push/notify.ts `badgeMayHaveChanged`): `apns-priority: 10` as an alert's and `apns-expiration: 0` instead of a
   * day (APNs tries once and never stores it for a phone that is off), and a place only while at least half of the places are free —
   * never queued, for the first attempt or a retry: `overloaded` at once instead, so that it never takes a place an alert may need.
   */
  spare?: true;
  /**
   * The JSON payload (at most 4 KB): as it is sent, or what makes it — called once a place is held, right before each attempt, the
   * first and every retry (push/notify.ts: what a push says is decided when it is sent). It must not reject; if it does, the push
   * is not sent (`rejected`). Null: nothing is to be sent any more — this attempt and every later one are not made (`withdrawn`).
   */
  payload: string | (() => Promise<string | null>);
}

/**
 * What Apple last said of the pair in effect on one environment (revision 5 §5): a push delivered with it (`delivered`), or the key
 * or its id refused there (`refused`: 403 `InvalidProviderToken` and the token's other refusals of a host, a key that does not cover
 * that environment), with when — or null: nothing yet since the pair took effect. Nothing else Apple says changes it.
 */
export type ApnsLastAnswer = { answer: "delivered" | "refused"; at: string } | null;
export type ApnsAnswers = Readonly<Record<PushEnv, ApnsLastAnswer>>;

export interface ApnsClient {
  /** Never throws: the outcome after at most `retryDelaysMs.length` retries. */
  send(n: ApnsNotification): Promise<ApnsOutcome>;
  /**
   * Whether there is a pair to sign with now (and the client is not closed): without one nothing is read or sent for a push, as when
   * push is not configured (src/push/notify.ts). Absent (a test's stand-in): yes.
   */
  hasKey?(): boolean;
  /** What Apple last said of the pair in effect, per environment (`ApnsLastAnswer`; the pair read first, as a send does). In memory. */
  lastAnswers?(): ApnsAnswers;
  /**
   * Ends every connection it opened — also one already closing gracefully (after a timeout or a 503) — gracefully, and
   * destroys what is still open after `graceMs` (default `CLOSE_GRACE_MS`); resolves by then at the latest. A push waiting
   * for a retry ends `closed`, and so does every later one.
   */
  close(graceMs?: number): Promise<void>;
}

/** How long `close` lets the connections end by themselves before it destroys them. */
export const CLOSE_GRACE_MS = 2_000;

export interface ApnsOptions {
  teamId: string;
  /** `apns-topic`: the app's bundle id. */
  topic: string;
  /**
   * The pair to sign with, read at each send (ONE CREDENTIAL AT A TIME, above): the app's reads slot `push` (src/site-keys.ts: the
   * back office's pair, else the deployment's); null — none: nothing is sent (`no_key`). Without it, the fixed `keyId` and `keyPem`
   * (a test's, a script's).
   */
  credential?: () => ApnsCredential | null;
  keyId?: string;
  /** The `.p8` key's PEM (a P-256 private key; `loadConfig` checked it). */
  keyPem?: string;
  /** Tests only (no variable sets it): a local server instead of Apple's (`APNS_ORIGINS`). */
  origins?: Readonly<Record<PushEnv, string>>;
  /**
   * The waits before each retry of a push APNs answered 429 `TooManyRequests` or 5xx, or whose connection broke or did not
   * answer in time ("You can retry with a delay, if you get the error code TooManyRequests"): default 2 s and 30 s, so at
   * most three attempts. Nothing else is retried. Apple suggests 15 minutes before resending after a 5xx; a "new
   * messages" push that late is replaced by the next message's anyway, so the wait here is short and bounded instead.
   */
  retryDelaysMs?: readonly number[];
  /** How long one attempt may take, in ms (default 10 s). */
  requestTimeoutMs?: number;
  /** The token's clock (tests move it). */
  now?: () => number;
  /** Pushes in flight at once (default 32), and how many may wait for a place (default 5 000); beyond, `overloaded`. */
  maxInFlight?: number;
  maxQueued?: number;
}

type Attempt = { status: number; reason: string | null } | { error: "network" | "timeout" };

const b64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

/** A provider token: an ES256 JWT naming the key by its id (`kid`), issued by the team (`iss`) at `at`. */
function signedToken(teamId: string, keyId: string, key: KeyObject, at: number): string {
  const head = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(at / 1000) }));
  const signature = sign("sha256", Buffer.from(`${head}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `${head}.${claims}.${b64url(signature)}`;
}

/** The pair a client signs with, as held: its number, its id and key text (what is compared), and the key parsed once. */
interface Held {
  number: number;
  keyId: string;
  keyText: string;
  key: KeyObject;
}

/**
 * The APNs sender: token-based (an ES256 JWT signed with `node:crypto`), over `node:http2`, one connection per APNs host kept
 * for as long as it lasts — and for as long as the pair it signs with (ONE CREDENTIAL AT A TIME, above). It reads nothing and
 * writes nothing of the database and logs nothing: the caller (src/push/notify.ts) deletes a `gone` device and counts the outcomes.
 */
export function createApnsClient(options: ApnsOptions): ApnsClient {
  const origins = options.origins ?? APNS_ORIGINS;
  const retryDelays = options.retryDelaysMs ?? [2_000, 30_000];
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  const now = options.now ?? Date.now;
  const maxInFlight = options.maxInFlight ?? 32;
  const maxQueued = options.maxQueued ?? 5_000;
  const fixed: ApnsCredential | null = options.keyId !== undefined && options.keyPem !== undefined ? { keyId: options.keyId, keyPem: options.keyPem } : null;
  const readPair = options.credential ?? (() => fixed);

  let closed = false;
  /** The pair in effect as last read, and the number the next change takes (0: none ever held). */
  let held: Held | null = null;
  let number = 0;
  /** The token in use: made with the pair of `number`. */
  let current: { jwt: string; issuedAt: number; number: number } | null = null;
  /** What Apple last said of the pair in effect, per host (`ApnsLastAnswer`). */
  const answers: Record<PushEnv, ApnsLastAnswer> = { production: null, sandbox: null };
  const sessions = new Map<PushEnv, http2.ClientHttp2Session>();
  /** Every connection opened and not yet closed — the current ones and those closing gracefully — for `close`. */
  const live = new Set<http2.ClientHttp2Session>();
  const waits = new Set<{ timer: NodeJS.Timeout; resolve: () => void }>();
  let inFlight = 0;
  const queue: Array<() => void> = [];
  /** Until when each host's pushes are paused (a refusal of the key or the topic there: THE RULE OF A PAUSE); 0: none. */
  const hostPausedUntil: Record<PushEnv, number> = { sandbox: 0, production: 0 };
  /** Tokens paused after `DeviceTokenNotForTopic`, until when (insertion order: the oldest first). */
  const pausedTokens = new Map<string, number>();

  /** Whether a push is paused now: its host's, or its token's. Never anything wider (THE RULE OF A PAUSE). */
  function paused(n: Pick<ApnsNotification, "token" | "env">): boolean {
    const at = now();
    if (at < hostPausedUntil[n.env]) return true;
    const until = pausedTokens.get(n.token);
    if (until === undefined) return false;
    if (at < until) return true;
    pausedTokens.delete(n.token);
    return false;
  }

  /** Starts a pause of `CONFIGURATION_PAUSE_MS`: of the push's host, or of its token alone. */
  function holdBack(n: Pick<ApnsNotification, "token" | "env">, scope: "host" | "token"): void {
    const until = now() + CONFIGURATION_PAUSE_MS;
    if (scope === "host") {
      hostPausedUntil[n.env] = until;
      return;
    }
    pausedTokens.delete(n.token);
    pausedTokens.set(n.token, until);
    if (pausedTokens.size > MAX_PAUSED_TOKENS) pausedTokens.delete(pausedTokens.keys().next().value!);
  }

  /**
   * The pair in effect from now on is `next` (null: none): its number goes up, the token is dropped, both hosts' connections are
   * retired — closed gracefully: what is on them finishes, nothing new goes on them, the next send opens another —, every pause is
   * cleared (the hosts' and the tokens': a token's `Forbidden` may have been the old pair's), and what Apple said of the pair before is
   * forgotten.
   */
  function changeTo(next: Omit<Held, "number"> | null): void {
    number += 1;
    held = next === null ? null : { ...next, number };
    current = null;
    for (const s of sessions.values()) if (!s.closed && !s.destroyed) s.close();
    sessions.clear();
    hostPausedUntil.sandbox = 0;
    hostPausedUntil.production = 0;
    pausedTokens.clear();
    answers.sandbox = null;
    answers.production = null;
  }

  /**
   * The pair in effect now (null: none to sign with): read (`readPair`) and compared with the one held by id and key text — the same
   * pair is the one held, whatever it was read from; another is parsed once and takes the next number (`changeTo`). A pair whose key
   * cannot be parsed is none.
   */
  function inEffect(): Held | null {
    let pair: ApnsCredential | null;
    try {
      pair = readPair();
    } catch {
      pair = null;
    }
    if (pair !== null && held !== null && pair.keyId === held.keyId && pair.keyPem === held.keyText) return held;
    let next: Omit<Held, "number"> | null = null;
    if (pair !== null) {
      try {
        next = { keyId: pair.keyId, keyText: pair.keyPem, key: createPrivateKey(pair.keyPem) };
      } catch {
        next = null;
      }
    }
    if (next !== null || held !== null) changeTo(next);
    return held;
  }

  /** What Apple said of the pair `cred` on `env`, kept only while that pair is still the one in effect (an older one's says nothing now). */
  function answered(cred: Held, env: PushEnv, answer: "delivered" | "refused"): void {
    if (inEffect()?.number === cred.number) answers[env] = { answer, at: new Date(now()).toISOString() };
  }

  /**
   * The provider token of `cred` (the pair in effect: read just before, with nothing awaited since): kept for `TOKEN_LIFETIME_MS`, or
   * made anew now (`fresh`) when it is at least `TOKEN_MIN_AGE_MS` old — and always made anew for a pair that is not the token's.
   */
  function providerToken(cred: Held, fresh = false): string {
    const at = now();
    const age = current === null || current.number !== cred.number ? Infinity : at - current.issuedAt;
    if (current === null || current.number !== cred.number || age >= TOKEN_LIFETIME_MS || (fresh && age >= TOKEN_MIN_AGE_MS)) {
      current = { jwt: signedToken(options.teamId, cred.keyId, cred.key, at), issuedAt: at, number: cred.number };
    }
    return current.jwt;
  }

  function connection(env: PushEnv): http2.ClientHttp2Session {
    const open = sessions.get(env);
    if (open && !open.closed && !open.destroyed) return open;
    const session = http2.connect(origins[env]);
    const forget = () => {
      if (sessions.get(env) === session) sessions.delete(env);
    };
    // A failure reaches the streams on it; the session itself is only forgotten (nothing is logged here).
    session.on("error", forget);
    session.on("goaway", forget);
    session.on("close", () => {
      forget();
      live.delete(session);
    });
    session.setTimeout(IDLE_CLOSE_MS, () => session.close());
    sessions.set(env, session);
    live.add(session);
    return session;
  }

  /** One attempt on `session` (the caller's: it decides what becomes of that connection afterwards). */
  function attempt(session: http2.ClientHttp2Session, n: ApnsNotification & { payload: string }, jwt: string): Promise<Attempt> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (a: Attempt) => {
        if (settled) return;
        settled = true;
        resolve(a);
      };
      let stream: http2.ClientHttp2Stream;
      try {
        stream = session.request({
          ":method": "POST",
          ":path": `/3/device/${n.token}`,
          authorization: `bearer ${jwt}`,
          "apns-topic": options.topic,
          "apns-push-type": "alert",
          // (A badge-only push changes the icon, so APNs takes it at 10 — delivered at once; at 5 the phone may hold it to save power.)
          "apns-priority": "10",
          ...(n.collapseId === undefined ? {} : { "apns-collapse-id": n.collapseId }),
          "apns-expiration": n.spare ? "0" : String(Math.floor(now() / 1000) + EXPIRY_S),
          "content-type": "application/json",
        });
      } catch {
        return done({ error: "network" });
      }
      let status = 0;
      const chunks: Buffer[] = [];
      let size = 0;
      stream.setTimeout(requestTimeoutMs, () => {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        done({ error: "timeout" });
      });
      stream.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0);
      });
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_ANSWER_BYTES) chunks.push(chunk);
      });
      stream.on("end", () => {
        if (status === 0) return done({ error: "network" });
        let reason: string | null = null;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString()) as { reason?: unknown };
          if (typeof parsed.reason === "string") reason = parsed.reason;
        } catch {
          // a 200 has no body; another without JSON is classed by its status alone
        }
        done({ status, reason });
      });
      stream.on("error", () => done({ error: "network" }));
      stream.on("close", () => done(status === 0 ? { error: "network" } : { status, reason: null }));
      stream.end(n.payload);
    });
  }

  /** Waits `ms` unless the client is closed meanwhile: false then. */
  function pause(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (closed) return resolve(false);
      const w = {
        timer: setTimeout(() => {
          waits.delete(w);
          resolve(!closed);
        }, ms),
        resolve: () => resolve(false),
      };
      w.timer.unref();
      waits.add(w);
    });
  }

  /**
   * A place: at once while one is free, else in the queue. A `spare` push: only while at least half of the places are free (a place
   * handed over from the queue is in use), never in the queue.
   */
  async function slot(spare = false): Promise<boolean> {
    if (spare) {
      if ((maxInFlight - inFlight) * 2 < maxInFlight) return false;
      inFlight++;
      return true;
    }
    if (inFlight < maxInFlight) {
      inFlight++;
      return true;
    }
    if (queue.length >= maxQueued) return false;
    await new Promise<void>((resolve) => queue.push(resolve));
    return true; // the place is handed over by `release`
  }

  function release(): void {
    const next = queue.shift();
    if (next) next();
    else inFlight--;
  }

  /**
   * A refusal of the configuration by the pair `cred`: the host's (or the token's) pushes paused for `CONFIGURATION_PAUSE_MS`, and a
   * refusal of the key on a host is what Apple last said there (`answers`); nothing gone. The caller checked that `cred` is still the
   * pair in effect.
   */
  function refused(n: ApnsNotification, cred: Held, why: Refusal, scope: "host" | "token"): ApnsOutcome {
    holdBack(n, scope);
    if (scope === "host" && (why === "auth" || why === "key_env")) answered(cred, n.env, "refused");
    return { outcome: "failed", why };
  }

  /**
   * One push, attempt after attempt, holding a place only while an attempt is under way: during a retry's wait the place
   * is given back (`waitOutside`), so one slow push never holds up the others. `noAnswer`: told of each attempt that got none.
   */
  async function deliver(n: ApnsNotification, waitOutside: (ms: number) => Promise<"ok" | "closed" | "overloaded">, noAnswer: () => void): Promise<ApnsOutcome> {
    let renewed = false;
    let restaled = false;
    for (let tries = 0; ; tries++) {
      if (closed) return { outcome: "failed", why: "closed" };
      // The pair first: a change clears the pauses it is the cause of.
      if (inEffect() === null) return { outcome: "failed", why: "no_key" };
      if (paused(n)) return { outcome: "failed", why: "paused" };
      // What it says, made now: the place is held, and this attempt goes next.
      let payload: string | null;
      try {
        payload = typeof n.payload === "string" ? n.payload : await n.payload();
      } catch {
        return { outcome: "failed", why: "rejected" };
      }
      if (payload === null) return { outcome: "withdrawn" };
      if (closed) return { outcome: "failed", why: "closed" };
      // Read again (the payload may have been a while): the pair this attempt is signed with, and its number.
      const cred = inEffect();
      if (cred === null) return { outcome: "failed", why: "no_key" };
      let session: http2.ClientHttp2Session | null = null;
      const jwt = providerToken(cred);
      let a: Attempt;
      try {
        session = connection(n.env);
        a = await attempt(session, { ...n, payload }, jwt);
      } catch {
        a = { error: "network" };
      }
      let again: ApnsFailure;
      if ("error" in a) {
        noAnswer();
        again = a.error;
        // Only the connection this attempt used, never one another push opened meanwhile. A broken connection forgets
        // itself (its `error` / `close`); one stream reset leaves it up, for this push's retry and everyone else's. A silent
        // one takes no new pushes (what is on it may still finish) and the retry opens another.
        if (a.error === "timeout") session?.close();
      } else if (a.status === 200) {
        answered(cred, n.env, "delivered");
        return { outcome: "sent" };
      } else {
        let verdict = verdictOf(a.status, a.reason);
        // A refusal for a pair no longer in effect (更换 or 清除 while it was out) says nothing of the one in effect: it pauses
        // nothing and is not what Apple last said. That push goes once more, at once, with the pair in effect now; a second such
        // refusal of the same push is retried as a broken connection is.
        if ((verdict.kind === "refused" || verdict.kind === "renew") && inEffect()?.number !== cred.number) {
          if (!restaled) {
            restaled = true;
            tries--;
            continue;
          }
          verdict = retry("network");
        }
        switch (verdict.kind) {
          case "gone":
            return { outcome: "gone" };
          case "rejected":
            return { outcome: "failed", why: "rejected" };
          case "refused":
            return refused(n, cred, verdict.why, verdict.scope);
          case "renew":
            // Once: with the token another push has renewed since this attempt's, or with one made anew now if this one is
            // old enough; else the configuration's (a clock that is off), on this host.
            if (!renewed) {
              renewed = true;
              if (current?.jwt !== jwt || providerToken(cred, true) !== jwt) {
                tries--;
                continue;
              }
            }
            return refused(n, cred, "auth", "host");
          case "retry":
            again = verdict.why;
            // A server going away (503), an idle timeout, an unrelated key on this connection: the retry takes a new one.
            if (verdict.newConnection) session?.close();
            break;
        }
      }
      const wait = retryDelays[tries];
      if (wait === undefined) return { outcome: "failed", why: again };
      const waited = await waitOutside(wait);
      if (waited !== "ok") return { outcome: "failed", why: waited };
    }
  }

  return {
    async send(n) {
      if (closed) return { outcome: "failed", why: "closed" };
      // The pair in effect before the pause check (a pause of the pair before it is cleared by the change).
      if (inEffect() === null) return { outcome: "failed", why: "no_key" };
      if (paused(n)) return { outcome: "failed", why: "paused" };
      if (!(await slot(n.spare))) return { outcome: "failed", why: "overloaded" };
      let holding = true;
      const waitOutside = async (ms: number): Promise<"ok" | "closed" | "overloaded"> => {
        release();
        holding = false;
        if (!(await pause(ms))) return "closed";
        if (!(await slot(n.spare))) return "overloaded";
        holding = true;
        return closed ? "closed" : "ok";
      };
      let unanswered = false;
      try {
        const result = await deliver(n, waitOutside, () => void (unanswered = true));
        return unanswered && result.outcome !== "sent" ? { ...result, unanswered } : result;
      } finally {
        if (holding) release();
      }
    },
    hasKey: () => !closed && inEffect() !== null,
    lastAnswers() {
      if (!closed) inEffect();
      return { production: answers.production, sandbox: answers.sandbox };
    },
    async close(graceMs = CLOSE_GRACE_MS) {
      closed = true;
      for (const w of waits) {
        clearTimeout(w.timer);
        w.resolve();
      }
      waits.clear();
      // Each push waiting for a place is handed one, finds the client closed, and gives it back.
      const waiting = queue.splice(0);
      inFlight += waiting.length;
      for (const resolve of waiting) resolve();
      sessions.clear();
      // Every connection ever opened that is not closed yet — a current one, and one already closing gracefully whose last
      // stream would otherwise keep it (and the process) alive until that stream's own timeout.
      await Promise.all(
        [...live].map(
          (s) =>
            new Promise<void>((resolve) => {
              if (s.destroyed) return resolve();
              const timer = setTimeout(() => {
                s.destroy();
                resolve();
              }, graceMs);
              timer.unref();
              s.once("close", () => {
                clearTimeout(timer);
                resolve();
              });
              if (!s.closed) s.close();
            }),
        ),
      );
      live.clear();
    },
  };
}

/** The device token `apnsKeyTest` addresses: 32 zero bytes, which no phone is given. */
const NO_DEVICE = "0".repeat(64);
/** What `apnsKeyTest` sends: a background push with nothing in it, kept by nobody (`apns-expiration: 0`). */
const TEST_PAYLOAD = JSON.stringify({ aps: { "content-available": 1 } });

/**
 * 测试 of push's pair (revision 5 §5): a token signed with it and ONE request to each host (`origins`, default Apple's) for a device
 * token that cannot exist. A 403 — `InvalidProviderToken`, `ExpiredProviderToken`, or the token's other refusals — on either host is
 * `refused`; no answer from a host (within `timeoutMs`) is `unreachable`; anything else on both is `not_refused`: Apple did not refuse
 * this key — never "works" (a 400 for the device does not prove the key may send to this app; a push delivered with it does, and
 * the row says so: `ApnsClient.lastAnswers`). A key that cannot be parsed is `refused`. Nothing is kept; nothing is logged.
 */
export async function apnsKeyTest(o: { teamId: string; topic: string; keyId: string; keyPem: string; origins?: Readonly<Record<PushEnv, string>>; timeoutMs?: number; now?: () => number }): Promise<"refused" | "unreachable" | "not_refused"> {
  let key: KeyObject;
  try {
    key = createPrivateKey(o.keyPem);
  } catch {
    return "refused";
  }
  const jwt = signedToken(o.teamId, o.keyId, key, (o.now ?? Date.now)());
  const origins = o.origins ?? APNS_ORIGINS;
  const timeoutMs = o.timeoutMs ?? 10_000;
  const ask = (origin: string): Promise<"refused" | "unreachable" | "not_refused"> =>
    new Promise((resolve) => {
      let session: http2.ClientHttp2Session | null = null;
      let settled = false;
      const done = (r: "refused" | "unreachable" | "not_refused") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session?.destroy();
        resolve(r);
      };
      const timer = setTimeout(() => done("unreachable"), timeoutMs);
      timer.unref();
      try {
        session = http2.connect(origin);
        session.on("error", () => done("unreachable"));
        const stream = session.request({
          ":method": "POST",
          ":path": `/3/device/${NO_DEVICE}`,
          authorization: `bearer ${jwt}`,
          "apns-topic": o.topic,
          "apns-push-type": "background",
          "apns-priority": "5",
          "apns-expiration": "0",
          "content-type": "application/json",
        });
        stream.on("response", (headers) => {
          const status = Number(headers[":status"] ?? 0);
          done(status === 403 ? "refused" : status > 0 ? "not_refused" : "unreachable");
        });
        stream.on("error", () => done("unreachable"));
        stream.on("close", () => done("unreachable"));
        stream.end(TEST_PAYLOAD);
      } catch {
        done("unreachable");
      }
    });
  const outcomes = await Promise.all([ask(origins.production), ask(origins.sandbox)]);
  return outcomes.includes("refused") ? "refused" : outcomes.includes("unreachable") ? "unreachable" : "not_refused";
}
