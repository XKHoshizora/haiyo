import { apnsKeyPem, apnsKeyText, isApnsKeyId, type AppleConfig } from "../config.ts";

/**
 * Push's signing key in the back office (docs/design/2026-12-09-admin-external-services.md, revision 5): Apple's push takes the `.p8`
 * key and that key's id (ten characters, in every token's header) TOGETHER — changed apart, the new key is signed under the old id and
 * Apple refuses every push. So slot `push` keeps ONE value, the JSON `{"keyId","p8"}`: there is no way to store one without the other.
 * The Team ID and the bundle id are no secrets and do not change with a key: they stay deployment variables (config.ts `AppleConfig`).
 *
 * Nothing here logs, throws with, or repeats a key.
 */

/** One APNs signing key: its Key ID and its PEM text (`apnsKeyText`). The PEM is a secret: never print this. */
export interface ApnsCredential {
  keyId: string;
  keyPem: string;
}

/** The slot of push's pair (src/site-key-slots.ts). */
export const PUSH_SLOT = "push";

/**
 * The deployment variable of push's key (`APNS_KEY_P8`, one of the service's own secrets so that no other use may name it). Its pair —
 * with `APNS_KEY_ID` — is what start-up checked (`AppleConfig.push`); it answers for the slot while the back office keeps none.
 */
export const PUSH_KEY_VARIABLE = "APNS_KEY_P8";

/** The value kept for slot `push`: the pair as one JSON object. */
export const pushPairValue = (c: ApnsCredential): string => JSON.stringify({ keyId: c.keyId, p8: c.keyPem });

/** The deployment's pair as slot `push`'s value (`AppleConfig.push`: all four variables set and well-formed), or null. */
export const deploymentPushValue = (push: AppleConfig["push"] | undefined): string | null => (push ? pushPairValue({ keyId: push.keyId, keyPem: push.keyPem }) : null);

/** The two fields of a value sent for slot `push`, as given (each still to be checked), or null when it is no such JSON object. */
export function pushFieldsOf(value: string): { keyId: unknown; p8: unknown } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const { keyId, p8 } = parsed as Record<string, unknown>;
  return typeof keyId === "string" && typeof p8 === "string" ? { keyId, p8 } : null;
}

/**
 * A pair typed in the back office, checked as start-up checks the variables (config.ts: the id ten capitals and digits, the key a
 * P-256 private key): the pair as it will be kept (the key's text as `apnsKeyText` makes it), or which of the two is wrong.
 */
export function checkPushPair(keyId: string, p8: string): { pair: ApnsCredential } | { wrong: "key_id" | "p8" | "both" } {
  const id = keyId.trim();
  const idOk = isApnsKeyId(id);
  const pem = apnsKeyPem(p8);
  if (idOk && pem !== null) return { pair: { keyId: id, keyPem: pem } };
  return { wrong: !idOk && pem === null ? "both" : idOk ? "p8" : "key_id" };
}

/**
 * The pair a value of slot `push` holds (the back office's, or `deploymentPushValue`), or null — the cheap reading done at each send:
 * the id's shape and the key's text, not the key itself (the sender parses a key once, when the pair changes: src/push/apns.ts).
 */
export function pushPairOf(value: string | null): ApnsCredential | null {
  if (value === null) return null;
  const fields = pushFieldsOf(value);
  if (fields === null || !isApnsKeyId(fields.keyId as string)) return null;
  const keyPem = apnsKeyText(fields.p8 as string);
  return keyPem === "" ? null : { keyId: fields.keyId as string, keyPem };
}
