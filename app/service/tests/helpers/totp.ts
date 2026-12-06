import { createHmac } from "node:crypto";

/**
 * The 6-digit code an authenticator app shows for an `otpauth://totp/…` URI (RFC 6238 over RFC 4226), written here with node:crypto so
 * that a test computes codes the way a phone does — not with the library under test. `atMs` moves the clock (a code of an earlier or a
 * later window).
 */
export function totpCode(uri: string, atMs: number = Date.now()): string {
  const url = new URL(uri);
  if (url.protocol !== "otpauth:") throw new Error("not an otpauth URI");
  const secret = url.searchParams.get("secret");
  if (!secret) throw new Error("the URI names no secret");
  const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase().replace("-", "");
  const digits = Number(url.searchParams.get("digits") ?? "6");
  const period = Number(url.searchParams.get("period") ?? "30");
  const counter = Math.floor(atMs / 1000 / period);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, base32Decode(secret)).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** RFC 4648 base32 (padding and case ignored). */
function base32Decode(text: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text.toUpperCase().replace(/=+$/, "")) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw new Error("not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
