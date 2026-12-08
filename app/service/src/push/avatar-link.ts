import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { isMissingBlob, type BlobStore } from "../attachments/blob.ts";
import { ReencodeRefused, reencodeImage } from "../attachments/reencode.ts";
import type { Queryable } from "../db.ts";
import { notFound } from "../errors.ts";
import { AVATAR_HEADERS, AVATAR_MAX_BYTES } from "../principals/avatar-upload.ts";

/**
 * The signed avatar link (NOTIF-AV): what a named push's `from.avatar` and `group.avatar` point at, for the iOS app's notification
 * service extension, which fetches it with no cookie. `GET {APP_ORIGIN}/api/push/avatar/{kind}/{id}/{exp}/{sig}`:
 *  - `kind` `p` (a principal: a person or an Agent) or `g` (a group); `id` its id; `exp` the end of the link's validity, in Unix seconds;
 *  - `sig` the HMAC-SHA-256, base64url (43 characters), over the layout version, `kind`, `id`, the avatar's CURRENT blob key and `exp`,
 *    under a key derived from `AUTH_SECRET` with HKDF-SHA-256 and the fixed label `AVATAR_LINK_INFO` (the service signed no other link it
 *    hands out; this is how providers/crypto.ts derives its key from its secret). The blob key is never in the link: a new picture (a new
 *    key, every upload) or none (removed, a group closed) leaves no link signed before it working.
 * It serves any stored custom picture (PNG, JPEG or WebP, of any size and shape) as the contract has it (NOTIF-AV2): a square JPEG of at
 * most 512 pixels a side and well under 1 MB, converted through attachments/reencode.ts (the centre square, the first frame, upright, no
 * metadata) and kept in a bounded cache by blob key (`pushPictures`). A picture that cannot be decoded (damaged, over the pixel limit) has
 * no link — the push leaves its `avatar` out — and the link to it is a 404. There is no size to ask for: anything after the signature, or
 * any query, is a path that is not there. Every
 * refusal is the plain 404 of such a path. Nothing here is logged, and the request log writes the link as its pattern (app.ts `redactUrl`).
 */

export const AVATAR_LINK_PATH = "/api/push/avatar";
/** HKDF `info`: binds the derived key to this one use of `AUTH_SECRET`. */
export const AVATAR_LINK_INFO = "agent-family/push-avatar-link/v1";
/** How long a link is good for at the least, from the moment it is made: two days (the contract: 48 hours). */
export const AVATAR_LINK_MIN_SECONDS = 48 * 3600;
/** A link's expiry is at a day's boundary (UTC): every push of one day carries the same link, and the phone can keep the picture. */
const DAY_SECONDS = 24 * 3600;
/** The most a picture the link serves may be: the contract's. */
export const PUSH_AVATAR_MAX_BYTES = 1024 * 1024;
export const PUSH_AVATAR_MAX_SIDE = 512;
/** The requests one client address may make of it a minute (times `RATE_LIMIT_SCALE`): an e-mail verification link's (auth/auth.ts). */
export const AVATAR_LINK_PER_MINUTE = 60;

export type AvatarKind = "p" | "g";

const keys = new Map<string, Buffer>();
function keyOf(secret: string): Buffer {
  let key = keys.get(secret);
  if (!key) {
    key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), AVATAR_LINK_INFO, 32));
    keys.set(secret, key);
  }
  return key;
}

const digest = (secret: string, kind: AvatarKind, id: string, blobKey: string, exp: number): Buffer =>
  createHmac("sha256", keyOf(secret)).update(`v1\u0000${kind}\u0000${id.toLowerCase()}\u0000${blobKey}\u0000${exp}`, "utf8").digest();

/** The signature of a link (base64url, no padding). */
export function signAvatarLink(secret: string, kind: AvatarKind, id: string, blobKey: string, exp: number): string {
  return digest(secret, kind, id, blobKey, exp).toString("base64url");
}

/** The expiry of a link made at `nowMs`: the first day's boundary at least `AVATAR_LINK_MIN_SECONDS` away (48 to 72 hours). */
export function avatarLinkExpiry(nowMs: number): number {
  return Math.ceil((Math.floor(nowMs / 1000) + AVATAR_LINK_MIN_SECONDS) / DAY_SECONDS) * DAY_SECONDS;
}

/** The whole link, on `origin` (APP_ORIGIN). */
export function avatarLink(origin: string, secret: string, kind: AvatarKind, id: string, blobKey: string, nowMs: number): string {
  const exp = avatarLinkExpiry(nowMs);
  return `${origin.replace(/\/+$/, "")}${AVATAR_LINK_PATH}/${kind}/${id.toLowerCase()}/${exp}/${signAvatarLink(secret, kind, id, blobKey, exp)}`;
}

/** The first `max + 1` bytes of a blob at most (one more says it is too large), or null when it is gone. */
async function readBounded(blobs: BlobStore, key: string, max: number): Promise<Buffer | null> {
  let stream: Readable;
  try {
    stream = await blobs.get(key);
  } catch (err) {
    if (isMissingBlob(err)) return null;
    throw err;
  }
  const chunks: Buffer[] = [];
  let n = 0;
  try {
    for await (const c of stream as AsyncIterable<Buffer>) {
      chunks.push(c);
      n += c.length;
      if (n > max) break;
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks).subarray(0, max + 1);
}

/** The one variant the link serves: the contract's square JPEG of at most `PUSH_AVATAR_MAX_SIDE`. Part of the cache's key. */
const VARIANT = `square-jpeg-${PUSH_AVATAR_MAX_SIDE}`;
/**
 * The cache's bounds. A 512² JPEG of an avatar is some 20 to 150 KB, so 16 MB keeps the pictures of a few hundred senders and groups —
 * every one a push burst names many times over — at a memory cost the service can always afford; the count bound keeps the entries of
 * pictures that cannot be decoded (no bytes) from growing without end.
 */
const CACHE_BYTES = 16 * 1024 * 1024;
const CACHE_ENTRIES = 2000;

export interface PushPictures {
  /** The link's JPEG of the stored picture `key`, or null when there is none to give (gone, too large to be an avatar, cannot be decoded). */
  jpeg(key: string): Promise<Buffer | null>;
  /** How many decodes were started (the tests' measure of the cache). */
  readonly encodes: number;
}

function createPushPictures(blobs: BlobStore): PushPictures {
  // Least recently used first (a Map keeps the order of insertion; a hit is moved to the end). A blob key is never reused — a new picture
  // is a new key — so an entry is never stale: it only ages out. A refusal (null) is kept too: decoding the same bytes again refuses again.
  const done = new Map<string, Buffer | null>();
  const running = new Map<string, Promise<Buffer | null>>();
  let bytes = 0;
  let encodes = 0;
  const remember = (id: string, value: Buffer | null) => {
    done.set(id, value);
    bytes += value?.length ?? 0;
    while (bytes > CACHE_BYTES || done.size > CACHE_ENTRIES) {
      const [oldest, old] = done.entries().next().value!;
      done.delete(oldest);
      bytes -= old?.length ?? 0;
    }
  };
  const convert = async (key: string): Promise<Buffer | null> => {
    // A stored avatar is at most the upload's cap; anything longer is not one to decode.
    const input = await readBounded(blobs, key, AVATAR_MAX_BYTES);
    if (input === null || input.length > AVATAR_MAX_BYTES) return null;
    encodes += 1;
    try {
      const out = await reencodeImage(input, { longSide: PUSH_AVATAR_MAX_SIDE, format: "jpeg", square: true });
      return out.data.length <= PUSH_AVATAR_MAX_BYTES ? out.data : null;
    } catch (err) {
      if (err instanceof ReencodeRefused) return null;
      throw err;
    }
  };
  return {
    get encodes() {
      return encodes;
    },
    jpeg(key) {
      const id = `${key}\u0000${VARIANT}`;
      if (done.has(id)) {
        const value = done.get(id)!;
        done.delete(id);
        done.set(id, value);
        return Promise.resolve(value);
      }
      // Requests at once for one picture share its one decode. A read that fails (not a picture that is gone) is not kept: tried again.
      let p = running.get(id);
      if (!p) {
        p = convert(key)
          .then((value) => {
            remember(id, value);
            return value;
          })
          .finally(() => running.delete(id));
        running.set(id, p);
      }
      return p;
    },
  };
}

const pictures = new WeakMap<BlobStore, PushPictures>();
/** The converted pictures of a blob store: one cache, shared by the pushes that decide on a link and the link that serves it. */
export function pushPictures(blobs: BlobStore): PushPictures {
  let p = pictures.get(blobs);
  if (!p) {
    p = createPushPictures(blobs);
    pictures.set(blobs, p);
  }
  return p;
}

/** The current avatar key of a link's subject, or null: a principal that is there and no deleted Agent; a group that is open. */
async function subjectKey(q: Queryable, kind: AvatarKind, id: string): Promise<string | null> {
  const { rows } = await q.query<{ avatar_key: string | null }>(
    kind === "p"
      ? `select p.avatar_key from principals p
          where p.id = $1 and not exists (select 1 from agents a where a.principal_id = p.id and a.deleted_at is not null)`
      : `select c.avatar_key from conversations c where c.id = $1 and c.type = 'group' and c.closed_at is null`,
    [id],
  );
  return rows[0]?.avatar_key ?? null;
}

/**
 * The links of a notifier's pushes: `url(kind, id, key)` is the link of that subject's picture `key`, or null when the link would not
 * serve it — the picture is gone or cannot be decoded (`pushPictures`), or cannot be read now — and the push then leaves its `avatar` out
 * (nothing else of it changes). The decision is the conversion itself, done here when the push is built and kept in the cache the link
 * reads, so a push never carries a link that will fail and the link's first fetch does not decode again.
 */
export function createPushAvatars(deps: { blobs: BlobStore; origin: string; secret: string; now?: () => number }): { url(kind: AvatarKind, id: string, key: string): Promise<string | null> } {
  const now = deps.now ?? Date.now;
  const converted = pushPictures(deps.blobs);
  return {
    async url(kind, id, key) {
      let jpeg: Buffer | null;
      try {
        jpeg = await converted.jpeg(key);
      } catch {
        return null;
      }
      return jpeg ? avatarLink(deps.origin, deps.secret, kind, id, key, now()) : null;
    },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIG = /^[A-Za-z0-9_-]{43}$/;

/**
 * `GET` (and its `HEAD`) `/api/push/avatar/:kind/:id/:exp/:sig`: no session — the signature is the permission. Each refusal (a field
 * malformed, a query, the link expired, the signature wrong for the subject's picture now, no picture, a deleted Agent or account, a closed
 * group, a picture that cannot be decoded) is the router's own 404 for a path that is not there. Throttled per client address
 * (`AVATAR_LINK_PER_MINUTE`, as an e-mail verification link is). The answer: the converted JPEG (`pushPictures`), `nosniff`, a sandbox CSP,
 * `Cache-Control: private, max-age` of what is left of the link (never more), and no cookie.
 */
export function registerAvatarLink(app: FastifyInstance): void {
  const { db, blobs, config } = app.deps;
  app.get<{ Params: { kind: string; id: string; exp: string; sig: string } }>(
    `${AVATAR_LINK_PATH}/:kind/:id/:exp/:sig`,
    { config: { rateLimit: { max: Math.max(1, Math.round(AVATAR_LINK_PER_MINUTE * config.rateLimitScale)), timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { kind, id, exp, sig } = req.params;
      if (Object.keys((req.query as object | undefined) ?? {}).length > 0 || req.url.includes("?")) throw notFound();
      if ((kind !== "p" && kind !== "g") || !UUID.test(id) || !/^[1-9][0-9]{0,11}$/.test(exp) || !SIG.test(sig)) throw notFound();
      const left = Number(exp) - Math.floor(Date.now() / 1000);
      if (left <= 0) throw notFound();
      const key = await subjectKey(db, kind, id);
      if (key === null) throw notFound();
      // Compared as written, not as decoded: a 43-character base64url ends in a character with two unused bits, so four
      // spellings decode to the same 32 bytes — only the one the site wrote is a link.
      const given = Buffer.from(sig, "ascii");
      const expected = Buffer.from(digest(config.authSecret, kind, id, key, Number(exp)).toString("base64url"), "ascii");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw notFound();
      const bytes = await pushPictures(blobs).jpeg(key);
      if (bytes === null) throw notFound();
      return reply
        .headers({ "x-content-type-options": AVATAR_HEADERS["x-content-type-options"], "content-security-policy": AVATAR_HEADERS["content-security-policy"], "cache-control": `private, max-age=${left}` })
        .type("image/jpeg")
        .send(bytes);
    },
  );
}
