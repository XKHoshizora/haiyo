import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Providers' API keys at rest. AES-256-GCM under a key derived from `PROVIDER_KEY_SECRET` with HKDF-SHA-256; a
 * random 12-byte nonce per seal; the provider row it belongs to — its owner and its id — as additional authenticated
 * data, so a value copied into another row, or another owner's, does not open there. Layout:
 * `version(1) = 2 | nonce(12) | tag(16) | ciphertext`. Besides this file, only `loadProviderForCall` (store.ts) ever
 * holds a key in plaintext, to hand it to the upstream call.
 *
 * The site's own keys for outside services (`site_secrets`, below) are sealed the same way under a derivation of their own.
 */

const VERSION = 2;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + NONCE_BYTES + TAG_BYTES;
/** HKDF `info`: binds the derived key to this one use of the secret. */
const INFO = "agent-family/provider-api-key/v1";

/** The provider row a key belongs to (both ids as the database writes them: lower-case UUIDs). */
export interface KeyRow {
  ownerId: string;
  providerId: string;
}

function derive(secret: string, info: string = INFO): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), info, 32));
}

/** The additional authenticated data of `row`'s key: the layout version, its owner and its id. */
function boundTo(row: KeyRow): Buffer {
  return Buffer.from(`agent-family/provider-api-key/v${VERSION}\u0000${row.ownerId}\u0000${row.providerId}`, "utf8");
}

/** One sealed value, `version | nonce | tag | ciphertext`, under `key` with `aad` authenticated beside it. */
function seal(plain: string, key: Buffer, aad: Buffer, version: number): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([version]), nonce, cipher.getAuthTag(), body]);
}

/** Opens what `seal` made with the same key, `aad` and version; throws `KeyUnreadableError` for anything else. */
function open(cipher: Buffer, key: Buffer, aad: Buffer, version: number): string {
  if (cipher.length < HEADER_BYTES || cipher[0] !== version) throw new KeyUnreadableError();
  const decipher = createDecipheriv("aes-256-gcm", key, cipher.subarray(1, 1 + NONCE_BYTES), { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(cipher.subarray(1 + NONCE_BYTES, HEADER_BYTES));
  try {
    return Buffer.concat([decipher.update(cipher.subarray(HEADER_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    throw new KeyUnreadableError();
  }
}

/** Seals a provider's API key for storage in `row` (`providers.key_cipher`). */
export function sealKey(plain: string, secret: string, row: KeyRow): Buffer {
  return seal(plain, derive(secret), boundTo(row), VERSION);
}

/**
 * A stored key that cannot be opened: another `PROVIDER_KEY_SECRET`, a value sealed for another row (moved or copied),
 * or a damaged one. Says nothing of the key.
 */
export class KeyUnreadableError extends Error {
  constructor() {
    super(
      "a stored provider key could not be opened: PROVIDER_KEY_SECRET differs from the one it was sealed with, it was sealed for another provider row, or the value is damaged",
    );
    this.name = "KeyUnreadableError";
  }
}

/** Opens what `sealKey` sealed for `row`; throws `KeyUnreadableError` for anything else. */
export function openKey(cipher: Buffer, secret: string, row: KeyRow): string {
  return open(cipher, derive(secret), boundTo(row), VERSION);
}

/**
 * The site's own keys for outside services (`site_secrets.sealed`, migration 122; docs/design/2026-12-09-admin-external-services.md,
 * revision 2 §6): the same root secret and cipher as a person's provider key, under a key of their OWN derivation (`SITE_INFO`) and
 * with the namespace, the layout version and the row's exact name — the slot of the use the key is for (revision 3: `image`,
 * `judge:<host>`) — as additional authenticated data. So a sealed value moved to another row of the table, another use's, does not open
 * there, and a person's sealed provider key put in this table does not open at all (another
 * derived key, another layout version) — nor a site key put in a provider's row.
 */
const SITE_VERSION = 1;
const SITE_INFO = "agent-family/site-secret/v1";

function boundToName(name: string): Buffer {
  return Buffer.from(`agent-family/site-secret/v${SITE_VERSION}\u0000${name}`, "utf8");
}

/** Seals a site key for storage in the row `name` of `site_secrets`. */
export function sealSiteKey(plain: string, secret: string, name: string): Buffer {
  return seal(plain, derive(secret, SITE_INFO), boundToName(name), SITE_VERSION);
}

/** Opens what `sealSiteKey` sealed for the row `name`; throws `KeyUnreadableError` for anything else. */
export function openSiteKey(cipher: Buffer, secret: string, name: string): string {
  return open(cipher, derive(secret, SITE_INFO), boundToName(name), SITE_VERSION);
}
