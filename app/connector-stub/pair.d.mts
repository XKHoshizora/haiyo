// Types of pair.mjs for app/service/tests/external/pairing*.test.ts (the stub itself is plain Node).
import type { KeyObject } from "node:crypto";

export declare const CONNECTOR_PAIR_PATH: string;
export declare const CONNECTOR_STATUS_PATH: string;

export interface StubPairKey {
  /** The raw 32 bytes of the Ed25519 public key, base64. */
  publicKey: string;
  privateKey: KeyObject;
}
export declare function makeKey(): StubPairKey;
export declare function pairingCheck(code: string, publicKey: string): string;
export declare function pairingStatusMessage(code: string, nonce: string): Buffer;

/** POSTs `body` as JSON to `path` on the site. */
export type StubPost = (path: string, body: unknown) => Promise<{ status: number; json: any }>;
export declare function fetchTransport(baseUrl: string): StubPost;

export type StubClaim = { ok: true; check: string; agrees: boolean } | { ok: false; status: number };
export declare function claim(
  post: StubPost,
  o: { code: string; key: StubPairKey; machine: string; os: "windows" | "macos" | "linux"; products: string[] },
): Promise<StubClaim>;

export type StubState =
  | { ok: true; state: "waiting" }
  | { ok: true; state: "confirmed"; connectionId: string; generation: number; product?: string }
  | { ok: true; state: "void" }
  | { ok: true; state: "expired" }
  | { ok: false; status?: number };
export declare function status(post: StubPost, code: string, key: StubPairKey, nonce?: string): Promise<StubState>;
export declare function waitConfirmed(
  post: StubPost,
  code: string,
  key: StubPairKey,
  o?: { everyMs?: number; attempts?: number; sleep?: (ms: number) => Promise<void> },
): Promise<StubState>;
