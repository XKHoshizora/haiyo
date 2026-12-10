import { createHmac, randomBytes, sign, type KeyObject } from "node:crypto";

/**
 * PAIRING, the connector's side (wiring 2026-12-08 §2 "Pairing"; contracts.ts): claim the owner's code with this computer's new public
 * key, the name its owner gave it, its OS and the products found → the site's six digits, which must equal the ones computed HERE from
 * the code and this key (`pairingCheck`) — the owner compares the ones this window shows with the site's; then ask, signed by the key,
 * how the claim stands until the owner's 确认 (or void / expired). The code is never printed, logged or kept, and it travels only in a
 * request's BODY — both routes are constant paths (EXT-3: a path is what proxies and access logs keep).
 */
export const PAIRING_CODE = /^[A-HJ-KM-NP-Z2-9]{8}$/;
export const CONNECTOR_PAIR_PATH = "/api/connector/pair";
export const CONNECTOR_STATUS_PATH = "/api/connector/pair/status";
/** A code as the owner typed it from the page: upper case, without spaces or a hyphen; null when it is not one. */
export function codeOf(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[\s-]/g, "");
  return PAIRING_CODE.test(code) ? code : null;
}
export const pairingStatusMessage = (code: string, nonce: string): Buffer => Buffer.from(`haiyo-pair-status\n${code}\n${nonce}`, "utf8");

/** contracts.ts `pairingCheck`: the first four bytes of HMAC-SHA256(key = the code, the raw public key), big-endian, its last six digits. */
export function pairingCheck(code: string, publicKey: string): string {
  const raw = Buffer.from(publicKey, "base64");
  if (raw.length !== 32) throw new Error("pairing: not a public key");
  return String(createHmac("sha256", code).update(raw).digest().readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

export type ConnectorOs = "windows" | "macos" | "linux";
export const osOf = (platform: NodeJS.Platform): ConnectorOs => (platform === "win32" ? "windows" : platform === "darwin" ? "macos" : "linux");

export interface Claim {
  code: string;
  publicKey: string;
  machine: string;
  os: ConnectorOs;
  products: string[];
}
/** `not_found`: any refusal (unknown, expired, used, claimed already — the site answers them alike); `check_mismatch`: digits not this key's. */
export type Claimed = { ok: true; check: string } | { ok: false; why: "not_found" | "check_mismatch" | "unreachable" };
/**
 * How a claim stands. `confirmed`: the connection, and the product the site bound it to (connector-several-products §2) — as the site said
 * it, absent from a site that says none (main.ts reads that as `PRODUCT_BEFORE_PRODUCTS`), `""` when what it said is no name.
 */
export type PairState = { state: "waiting" } | { state: "confirmed"; connectionId: string; generation: number; product?: string } | { state: "void" } | { state: "expired" };

async function post(site: string, path: string, body: unknown): Promise<{ status: number; json: unknown } | null> {
  try {
    const res = await fetch(new URL(path, site), { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  } catch {
    return null;
  }
}

export async function claimPairing(site: string, c: Claim): Promise<Claimed> {
  const r = await post(site, CONNECTOR_PAIR_PATH, c);
  if (r === null || r.status >= 500) return { ok: false, why: "unreachable" };
  const check = (r.json as { check?: unknown } | null)?.check;
  if (r.status !== 200 || typeof check !== "string") return { ok: false, why: "not_found" };
  return check === pairingCheck(c.code, c.publicKey) ? { ok: true, check } : { ok: false, why: "check_mismatch" };
}

/** One signed status question; null when the site does not answer it (refused alike, or unreachable). */
export async function pairingStatus(site: string, code: string, key: KeyObject): Promise<PairState | null> {
  const nonce = randomBytes(24).toString("base64url");
  const sig = sign(null, pairingStatusMessage(code, nonce), key).toString("base64");
  const r = await post(site, CONNECTOR_STATUS_PATH, { code, nonce, sig });
  if (r === null || r.status !== 200) return null;
  const s = r.json as Partial<{ state: string; connectionId: string; generation: number; product: unknown }> | null;
  if (s?.state === "confirmed" && typeof s.connectionId === "string" && Number.isSafeInteger(s.generation)) {
    // ABSENT, the product is a site's from before products (main.ts: the one product there was); present, it must be a name — anything
    // else is no product this connector could hold, read as none it has (main.ts keeps nothing then), never as the one from before.
    const product = s.product === undefined ? {} : { product: typeof s.product === "string" ? s.product : "" };
    return { state: "confirmed", connectionId: s.connectionId, generation: s.generation!, ...product };
  }
  if (s?.state === "waiting" || s?.state === "void" || s?.state === "expired") return { state: s.state };
  return null;
}

/**
 * Asks until the claim is decided: every `everyMs` (3 s: the owner sees the window move on soon after 确认, and the code's 10 minutes
 * make at most 200 questions), over at most the code's 10 minutes (migration 103) — then `expired`.
 */
export async function waitForConfirmation(site: string, code: string, key: KeyObject, o: { everyMs?: number; forMs?: number } = {}): Promise<Exclude<PairState, { state: "waiting" }>> {
  const every = o.everyMs ?? 3_000;
  const end = Date.now() + (o.forMs ?? 10 * 60_000);
  while (Date.now() < end) {
    const s = await pairingStatus(site, code, key);
    if (s !== null && s.state !== "waiting") return s;
    await new Promise((r) => setTimeout(r, every));
  }
  return { state: "expired" };
}
