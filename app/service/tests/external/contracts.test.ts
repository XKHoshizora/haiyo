import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_PAIR_PATH,
  CONNECTOR_STATUS_PATH,
  EXTERNAL_MIGRATIONS,
  pairClaim,
  pairingCheck,
  pairingStatusMessage,
  pairStatus,
  V1_PRODUCTS,
} from "../../src/agents/external/contracts.ts";
import { formOf, FORMS } from "../../src/agents/external/profile.ts";
import { PRODUCTS } from "../../src/agents/external/kind.ts";
import { loadConfig } from "../../src/config.ts";

// External Agents, wiring page 2026-12-08 §2 (Pairing), task X0: the contracts P1 (the service's pairing routes), C1 (the connector) and W1
// (the web card) are built against apart from one another. No database: what is fixed here is arithmetic and shapes.

const key = (byte: number): string => Buffer.alloc(32, byte).toString("base64");

describe("the pairing check — the six digits both screens show", () => {
  // FIXED VECTORS: P1's routes and C1's connector both compute these; a change here is a change of the protocol.
  it("is the first four bytes of HMAC-SHA256(key = the code, the raw public key) as a number, its last six decimal digits", () => {
    expect(pairingCheck("ABCD2345", key(0))).toBe("458640");
    expect(pairingCheck("ABCD2345", key(1))).toBe("742087");
    expect(pairingCheck("ZZZZ9999", key(0))).toBe("920133");
    expect(pairingCheck("ABCD2345", key(255))).toBe("240524");
  });

  it("is that arithmetic and nothing else, always six digits, and changes with the code and with the key", () => {
    for (const [code, k] of [["ABCD2345", key(7)], ["QRST6789", key(7)], ["ABCD2345", key(8)]] as const) {
      const mac = createHmac("sha256", code).update(Buffer.from(k, "base64")).digest();
      expect(pairingCheck(code, k)).toBe(String(mac.readUInt32BE(0) % 1_000_000).padStart(6, "0"));
      expect(pairingCheck(code, k)).toMatch(/^\d{6}$/);
    }
    expect(new Set([pairingCheck("ABCD2345", key(7)), pairingCheck("QRST6789", key(7)), pairingCheck("ABCD2345", key(8))]).size).toBe(3);
  });

  it("refuses a key that is not 32 raw bytes in base64 (never a check for something that is no key)", () => {
    expect(() => pairingCheck("ABCD2345", Buffer.alloc(31).toString("base64"))).toThrow();
    expect(() => pairingCheck("ABCD2345", "not a key")).toThrow();
  });
});

describe("the connector's two pairing requests", () => {
  it("a claim: the code, the raw key, the machine's name, its OS, the products found — nothing else", () => {
    const ok = { code: "ABCD2345", publicKey: key(3), machine: "书房的电脑", os: "windows", products: ["claude_code"] };
    expect(pairClaim.parse(ok)).toEqual(ok);
    expect(pairClaim.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(pairClaim.safeParse({ ...ok, code: "abc" }).success).toBe(false);
    expect(pairClaim.safeParse({ ...ok, publicKey: "short" }).success).toBe(false);
    expect(pairClaim.safeParse({ ...ok, machine: "" }).success).toBe(false);
    expect(pairClaim.safeParse({ ...ok, os: "beos" }).success).toBe(false);
    expect(pairClaim.safeParse({ ...ok, products: ["word"] }).success).toBe(false);
  });

  it("a status question: a nonce of the connector's and its signature of `pairingStatusMessage`", () => {
    expect(pairStatus.safeParse({ nonce: "n".repeat(22), sig: "s".repeat(88) }).success).toBe(true);
    expect(pairStatus.safeParse({ nonce: "", sig: "x" }).success).toBe(false);
    expect(pairingStatusMessage("ABCD2345", "nonce-1").toString("utf8")).toBe("haiyo-pair-status\nABCD2345\nnonce-1");
  });

  it("the paths are the page's", () => {
    expect(CONNECTOR_PAIR_PATH).toBe("/api/connector/pair");
    expect(CONNECTOR_STATUS_PATH("ABCD2345")).toBe("/api/connector/pair/ABCD2345/status");
  });
});

describe("forms come from the site, by (product, billing)", () => {
  it("Claude Code on a subscription is full (the E1 addendum, 2026-12-07); nothing else is offered in v1 — key mode neither", () => {
    expect(formOf("claude_code", "subscription")).toBe("full");
    expect(formOf("claude_code", "key")).toBeNull();
    for (const p of PRODUCTS) if (p !== "claude_code") for (const b of ["subscription", "key", "vendor"] as const) expect(formOf(p, b)).toBeNull();
    expect(V1_PRODUCTS).toEqual(["claude_code"]);
    expect(Object.keys(FORMS)).toEqual(["claude_code"]);
  });
});

describe("the migrations this pass adds, and the switch", () => {
  it("106 is H1's, 107 is P1's", () => {
    expect(EXTERNAL_MIGRATIONS).toEqual({ runProcessor: "106_external_run_processor", pairing: "107_external_pairing_claims", checkFailed: "108_external_check_failed" });
  });

  it("EXTERNAL: unset is off; {enabled} alone is read; anything else is refused", () => {
    const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) };
    const read = (v?: string) => loadConfig({ ...base, ...(v === undefined ? {} : { EXTERNAL: v }) }).externalSwitch;
    expect(read()).toEqual({ enabled: false });
    expect(read("")).toEqual({ enabled: false });
    expect(read('{"enabled":true}')).toEqual({ enabled: true });
    expect(() => read('{"enabled":"yes"}')).toThrow(/EXTERNAL/);
    expect(() => read('{"enabled":true,"more":1}')).toThrow(/EXTERNAL/);
  });
});
