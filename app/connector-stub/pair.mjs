// The stub connector's PAIRING (wiring 2026-12-08 §2 "Pairing"; design 2026-12-01 §4.1) — what a connector does before it has a
// connection: make an Ed25519 key, claim the owner's code with the public key and the machine's name, show the six digits, and ask how
// the claim stands (signed by the key) until the owner confirmed it. As app/service/src/agents/external/contracts.ts defines it and
// pairing.ts answers it. Plain Node (>= 22), no dependency.
//
// What a real connector (task C1) must copy is marked "C1:".
//
// Never logged or emitted: the code, the key, the machine's name. Nothing here writes anything anywhere.

import { createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";

// Both routes are constant paths; the code travels in each body (EXT-3: never in a URL a proxy or an access log keeps).
export const CONNECTOR_PAIR_PATH = "/api/connector/pair";
export const CONNECTOR_STATUS_PATH = "/api/connector/pair/status";

/** C1: a key pair of its own (a real connector keeps it in the OS keychain, else a 0600 file). `publicKey`: the raw 32 bytes, base64. */
export function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"), privateKey };
}

/**
 * C1: the six digits this side shows, computed HERE from the code and its own key (never taken from the site's answer): the first four
 * bytes of HMAC-SHA256(key = the code, message = the raw public key), big-endian, mod 10^6, zero-padded (contracts.ts `pairingCheck`).
 */
export function pairingCheck(code, publicKey) {
  const raw = Buffer.from(publicKey, "base64");
  if (raw.length !== 32) throw new Error("pairing: not a public key");
  return String(createHmac("sha256", code).update(raw).digest().readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

/** The message the status question signs (contracts.ts `pairingStatusMessage`). */
export const pairingStatusMessage = (code, nonce) => Buffer.from(`haiyo-pair-status\n${code}\n${nonce}`, "utf8");

/** A transport that POSTs JSON to the site at `baseUrl` with `fetch`. Tests pass their own (`(path, body) => {status, json}`). */
export const fetchTransport = (baseUrl) => async (path, body) => {
  const r = await fetch(new URL(path, baseUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
};

/**
 * C1: claims `code` for this machine. `{ok: true, check, agrees}` — `check` the digits to show (this side's own), `agrees` whether the
 * site computed the same (a site that disagrees is not the one the code came from: show nothing, stop); `{ok: false}` for any refusal (the
 * site answers every one alike: unknown, expired, used, claimed already).
 */
export async function claim(post, { code, key, machine, os, products }) {
  const r = await post(CONNECTOR_PAIR_PATH, { code, publicKey: key.publicKey, machine, os, products });
  if (r.status !== 200 || typeof r.json?.check !== "string") return { ok: false, status: r.status };
  const check = pairingCheck(code, key.publicKey);
  return { ok: true, check, agrees: r.json.check === check };
}

/** C1: how the claim stands, asked with a fresh nonce signed by the key. `{ok: true, ...PairState}` or `{ok: false}` (not this key's, or gone). */
export async function status(post, code, key, nonce = randomBytes(24).toString("base64url")) {
  const sig = sign(null, pairingStatusMessage(code, nonce), key.privateKey).toString("base64");
  const r = await post(CONNECTOR_STATUS_PATH, { code, nonce, sig });
  if (r.status !== 200 || typeof r.json?.state !== "string") return { ok: false, status: r.status };
  return { ok: true, ...r.json };
}

/**
 * C1: asks every `everyMs` until the claim is no longer `waiting`, or `attempts` questions were asked. The defaults: every 2 s is 30 a
 * minute, half the site's per-address budget for these routes (60 a minute, pairing.ts), leaving room for the claim and a retry; 300 of
 * them are the code's 10 minutes, after which the answer can only be `expired`. The last answer.
 */
export async function waitConfirmed(post, code, key, { everyMs = 2_000, attempts = 300, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last = { ok: false };
  for (let i = 0; i < attempts; i += 1) {
    last = await status(post, code, key);
    if (!last.ok || last.state !== "waiting") return last;
    await sleep(everyMs);
  }
  return last;
}
