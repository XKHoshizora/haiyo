import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { isMissingBlob, type BlobStore } from "../attachments/blob.ts";
import { sniff } from "../attachments/sniff.ts";
import type { Queryable } from "../db.ts";
import { notFound } from "../errors.ts";
import { AVATAR_HEADERS, SNIFF_BYTES } from "../principals/avatar-upload.ts";

/**
 * The signed avatar link (NOTIF-AV): what a named push's `from.avatar` and `group.avatar` point at, for the iOS app's notification
 * service extension, which fetches it with no cookie. `GET {APP_ORIGIN}/api/push/avatar/{kind}/{id}/{exp}/{sig}`:
 *  - `kind` `p` (a principal: a person or an Agent) or `g` (a group); `id` its id; `exp` the end of the link's validity, in Unix seconds;
 *  - `sig` the HMAC-SHA-256, base64url (43 characters), over the layout version, `kind`, `id`, the avatar's CURRENT blob key and `exp`,
 *    under a key derived from `AUTH_SECRET` with HKDF-SHA-256 and the fixed label `AVATAR_LINK_INFO` (the service signed no other link it
 *    hands out; this is how providers/crypto.ts derives its key from its secret). The blob key is never in the link: a new picture (a new
 *    key, every upload) or none (removed, a group closed) leaves no link signed before it working.
 * It serves the picture as stored, and only one the contract can carry (`pushableType`: JPEG or PNG, square, at most 512 pixels a side and
 * 1 MB): the service has no image codec to resize or convert one (a WebP, a larger one), so such a picture has no link at all — the push
 * leaves its `avatar` out. There is no size to ask for: anything after the signature, or any query, is a path that is not there. Every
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

/**
 * The stored size of a PNG or a JPEG from its first bytes (the web's ui/avatarCrop.js `imageSize`, those two formats), or null (another
 * format, cut off, damaged, a JPEG whose frame header is beyond the bytes given).
 */
export function imageSize(bytes: Buffer): { width: number; height: number } | null {
  const n = bytes.length;
  if (n >= 24 && bytes[0] === 0x89 && bytes.toString("latin1", 1, 4) === "PNG" && bytes.toString("latin1", 12, 16) === "IHDR") {
    const w = bytes.readUInt32BE(16);
    const h = bytes.readUInt32BE(20);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }
  if (n >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let p = 2;
    while (p + 4 <= n) {
      if (bytes[p] !== 0xff) return null;
      const marker = bytes[p + 1]!;
      if (marker === 0xff) {
        p += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        p += 2;
        continue;
      }
      if (marker === 0xda || marker === 0xd9) return null;
      const length = bytes.readUInt16BE(p + 2);
      if (length < 2) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (p + 9 > n) return null;
        const h = bytes.readUInt16BE(p + 5);
        const w = bytes.readUInt16BE(p + 7);
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      p += 2 + length;
    }
  }
  return null;
}

/** The type a stored picture is served as by the link — `image/jpeg` or `image/png` — when the contract can carry it as it is; else null. */
export async function pushableType(bytes: Buffer): Promise<"image/jpeg" | "image/png" | null> {
  if (bytes.length === 0 || bytes.length > PUSH_AVATAR_MAX_BYTES) return null;
  const { mime } = await sniff(bytes.subarray(0, SNIFF_BYTES));
  if (mime !== "image/jpeg" && mime !== "image/png") return null;
  const size = imageSize(bytes);
  return size !== null && size.width === size.height && size.width <= PUSH_AVATAR_MAX_SIDE ? mime : null;
}

/** The first `PUSH_AVATAR_MAX_BYTES + 1` bytes of a blob at most (one more says it is too large), or null when it is gone. */
async function readBounded(blobs: BlobStore, key: string): Promise<Buffer | null> {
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
      if (n > PUSH_AVATAR_MAX_BYTES) break;
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks).subarray(0, PUSH_AVATAR_MAX_BYTES + 1);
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

/** Which stored pictures a link can serve, by blob key (a key is never reused: a new picture is a new key). At most `CACHE_MAX`. */
const CACHE_MAX = 2000;

/**
 * The links of a notifier's pushes: `url(kind, id, key)` is the link of that subject's picture `key`, or null when the picture is not one
 * the link can serve (`pushableType`), is gone, or cannot be read now (the push then leaves its `avatar` out: nothing else of it changes).
 * Whether a key can be served is kept (keys are never reused), so a push reads a picture once.
 */
export function createPushAvatars(deps: { blobs: BlobStore; origin: string; secret: string; now?: () => number }): { url(kind: AvatarKind, id: string, key: string): Promise<string | null> } {
  const now = deps.now ?? Date.now;
  const known = new Map<string, boolean>();
  return {
    async url(kind, id, key) {
      let fits = known.get(key);
      if (fits === undefined) {
        try {
          const bytes = await readBounded(deps.blobs, key);
          fits = bytes !== null && (await pushableType(bytes)) !== null;
        } catch {
          return null;
        }
        if (known.size >= CACHE_MAX) known.delete(known.keys().next().value!);
        known.set(key, fits);
      }
      return fits ? avatarLink(deps.origin, deps.secret, kind, id, key, now()) : null;
    },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIG = /^[A-Za-z0-9_-]{43}$/;

/**
 * `GET` (and its `HEAD`) `/api/push/avatar/:kind/:id/:exp/:sig`: no session — the signature is the permission. Each refusal (a field
 * malformed, a query, the link expired, the signature wrong for the subject's picture now, no picture, a deleted Agent or account, a closed
 * group, a picture the link cannot serve) is the router's own 404 for a path that is not there. Throttled per client address
 * (`AVATAR_LINK_PER_MINUTE`, as an e-mail verification link is). The answer: the bytes as stored, their type, `nosniff`, a sandbox CSP,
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
      const given = Buffer.from(sig, "base64url");
      const expected = digest(config.authSecret, kind, id, key, Number(exp));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw notFound();
      const bytes = await readBounded(blobs, key);
      const type = bytes === null ? null : await pushableType(bytes);
      if (bytes === null || type === null) throw notFound();
      return reply
        .headers({ "x-content-type-options": AVATAR_HEADERS["x-content-type-options"], "content-security-policy": AVATAR_HEADERS["content-security-policy"], "cache-control": `private, max-age=${left}` })
        .type(type)
        .send(bytes);
    },
  );
}
