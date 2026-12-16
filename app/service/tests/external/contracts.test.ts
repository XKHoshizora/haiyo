import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CHECK_FAILURES,
  CONNECTOR_PAIR_PATH,
  CONNECTOR_STATUS_PATH,
  EXTERNAL_MIGRATIONS,
  LAUNCH_BILLINGS,
  pairClaim,
  pairingCheck,
  pairingStatusMessage,
  pairStatus,
  ownerConfirm,
  externalAgentCreate,
} from "../../src/agents/external/contracts.ts";
import * as contracts from "../../src/agents/external/contracts.ts";
import { BOUNDS_KEY_LAUNCH, EXTERNAL_FRIEND_CHAT, EXTERNAL_TAKES_ERRANDS, externalOffersOf, formOf, FORMS } from "../../src/agents/external/profile.ts";
import { parseInbound, readCostUsd, REPORTED_COST_CEILING_USD } from "../../src/agents/external/socket.ts";
import { PRODUCT_BEFORE_PRODUCTS, PRODUCTS } from "../../src/agents/external/kind.ts";
import { connectorHandedOut, loadConfig } from "../../src/config.ts";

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
    // (EXT-3) The code is in the body: a question without it is no question.
    expect(pairStatus.safeParse({ code: "ABCD2345", nonce: "n".repeat(22), sig: "s".repeat(88) }).success).toBe(true);
    expect(pairStatus.safeParse({ nonce: "n".repeat(22), sig: "s".repeat(88) }).success).toBe(false);
    expect(pairStatus.safeParse({ code: "ABCD2345", nonce: "", sig: "x" }).success).toBe(false);
    expect(pairingStatusMessage("ABCD2345", "nonce-1").toString("utf8")).toBe("haiyo-pair-status\nABCD2345\nnonce-1");
  });

  it("the paths are the page's", () => {
    expect(CONNECTOR_PAIR_PATH).toBe("/api/connector/pair");
    // (EXT-3) A constant path: the code travels in the body.
    expect(CONNECTOR_STATUS_PATH).toBe("/api/connector/pair/status");
  });
});

describe("forms come from the site, by (product, billing)", () => {
  it("Claude Code on a subscription is full (the E1 addendum, 2026-12-07); and on its owner's own key since E1k passed (2026-12-07); Codex on a subscription alone since its real-machine check (2026-12-11), never on a key; DeepSeek Harness's desktop plugin on a subscription alone (2026-12-11), never on a key; no other product is offered", () => {
    expect(formOf("claude_code", "subscription")).toBe("full");
    expect(formOf("claude_code", "key")).toBe("full");
    expect(formOf("codex", "subscription")).toBe("full");
    expect(formOf("codex", "key")).toBeNull();
    expect(formOf("codex", "vendor")).toBeNull();
    expect(formOf("deepseek_harness", "subscription")).toBe("full");
    expect(formOf("deepseek_harness", "key")).toBeNull();
    expect(formOf("deepseek_harness", "vendor")).toBeNull();
    const opened = new Set(["claude_code", "codex", "deepseek_harness"]);
    for (const p of PRODUCTS) if (!opened.has(p)) for (const b of ["subscription", "key", "vendor"] as const) expect(formOf(p, b)).toBeNull();
    expect(Object.keys(FORMS)).toEqual(["claude_code", "codex", "deepseek_harness"]);
  });

  it("what the connect card may offer is read from the same table (key billing D8): the key since the controller's flip; Codex and DeepSeek Harness on a subscription alone", () => {
    expect(externalOffersOf(PRODUCTS)).toEqual([
      { product: "claude_code", forms: { subscription: "full", key: "full" } },
      { product: "codex", forms: { subscription: "full" } },
      { product: "deepseek_harness", forms: { subscription: "full" } },
    ]);
    // A product FORMS lists nothing for is not offered at all.
    expect(externalOffersOf(["hermes"])).toEqual([]);
  });

  it("FORMS is the one gate for opening a product (connector-several-products §9): no separate list of offered products is left; creation and the 确认 take every product, and what is offered is FORMS's", () => {
    expect(Object.keys(contracts)).not.toContain("V1_PRODUCTS");
    for (const p of PRODUCTS) {
      expect(externalAgentCreate.shape.product.safeParse(p).success).toBe(true);
      expect(ownerConfirm.safeParse({ check: "123456", product: p }).success).toBe(true);
    }
    expect(externalAgentCreate.shape.product.safeParse("word").success).toBe(false);
    // A page from before products sends none: still a 确认.
    expect(ownerConfirm.safeParse({ check: "123456" }).success).toBe(true);
    expect(PRODUCT_BEFORE_PRODUCTS).toBe("claude_code");
  });

  it("(§6) THE rule, in formOf alone: a product that cannot bound and report a key launch is never `full` on a key — owner_only there; its subscription form and Claude Code's are as FORMS says", () => {
    expect(BOUNDS_KEY_LAUNCH.claude_code).toBe(true);
    for (const p of PRODUCTS) if (p !== "claude_code") expect(BOUNDS_KEY_LAUNCH[p]).toBe(false);
    // A stand-in (tests only): Codex opened `full` on a key too — the rule makes the key owner_only; its row as it was, after.
    const forms = FORMS as Record<string, Record<string, string> | undefined>;
    const before = forms.codex;
    forms.codex = { subscription: "full", key: "full" };
    try {
      expect(formOf("codex", "key")).toBe("owner_only");
      expect(formOf("codex", "subscription")).toBe("full");
      expect(externalOffersOf(["codex"])).toEqual([{ product: "codex", forms: { subscription: "full", key: "owner_only" } }]);
      // Claude Code bounds its key launch: full on a key.
      expect(formOf("claude_code", "key")).toBe("full");
      forms.codex = { key: "owner_only" };
      expect(formOf("codex", "key")).toBe("owner_only");
    } finally {
      forms.codex = before;
    }
    expect(FORMS.codex).toEqual({ subscription: "full" });
  });

  it("external Agents take incoming errands as their standing lets them, since the owner's decision of 2026-12-10 (E-ERR R1–R5 passed 2026-12-09; key billing D9)", () => {
    expect(EXTERNAL_TAKES_ERRANDS).toBe(true);
  });

  it("friend chat stays closed for external Agents whenever Agent friends merge (the errands page D8, slice A A6)", () => {
    expect(EXTERNAL_FRIEND_CHAT).toBe(false);
  });
});

describe("key billing's frames (D2, D4, D5, D6)", () => {
  const ref = { offerId: "6f9619ff-8b86-4d11-b42d-00c04fc964ff", runId: "7f9619ff-8b86-4d11-b42d-00c04fc964ff", attempt: 1 };

  it("an offer says who may pay: key, subscription or the owner's own (login first)", () => {
    expect(LAUNCH_BILLINGS).toEqual(["key", "subscription", "owner"]);
  });

  it("a result may say which payer its launch used and what the product reported it cost; a failure only the cost — never a key", () => {
    expect(parseInbound({ type: "run.result", ...ref, text: "hi", seen: "key", costUsd: 0.0123 })).toMatchObject({ seen: "key", costUsd: 0.0123 });
    expect(parseInbound({ type: "run.result", ...ref, text: "hi", seen: "subscription" })).toMatchObject({ seen: "subscription" });
    // A connector from before key billing says neither: read as before.
    expect(parseInbound({ type: "run.result", ...ref, text: "hi" })).toMatchObject({ text: "hi" });
    expect(parseInbound({ type: "run.result", ...ref, text: "hi", seen: "vendor" })).toBeNull();
    expect(parseInbound({ type: "run.failed", ...ref, code: "key_refused", costUsd: 0 })).toMatchObject({ code: "key_refused", costUsd: 0 });
    // `seen` on a failure is not read (a strict object would refuse it; this one drops what it does not know).
    expect(parseInbound({ type: "run.failed", ...ref, code: "key_refused", seen: "key" })).not.toHaveProperty("seen");
  });

  it("a reported cost is the owner's program's word (F3): kept only finite and 0 or more, never above the ceiling — the answer itself always read", () => {
    expect(REPORTED_COST_CEILING_USD).toBe(12);
    const read = (costUsd: unknown) => parseInbound({ type: "run.result", ...ref, text: "hi", costUsd });
    // Negative, not a number, a value JSON reads as infinite: the frame and its answer read, the cost not known (the nominal counts).
    for (const bad of [-1, "0.5", null, true, JSON.parse("1e400")]) {
      const f = read(bad);
      expect(f).toMatchObject({ type: "run.result", text: "hi" });
      expect(f).not.toHaveProperty("costUsd");
    }
    expect(read(1e300)).toMatchObject({ costUsd: REPORTED_COST_CEILING_USD });
    expect(read(Number.MAX_VALUE)).toMatchObject({ costUsd: REPORTED_COST_CEILING_USD });
    expect(read(0.5)).toMatchObject({ costUsd: 0.5 });
    expect(readCostUsd(Number.NaN)).toBeUndefined();
    expect(parseInbound({ type: "run.failed", ...ref, code: "max_turns", costUsd: 1e9 })).toMatchObject({ costUsd: REPORTED_COST_CEILING_USD });
  });

  it("a refused key is kept for the owner's card as a failed self-check is (migration 111)", () => {
    expect(CHECK_FAILURES).toEqual(["self_check_failed", "key_refused"]);
  });
});

describe("the migrations this pass adds, and the switch", () => {
  it("106 is H1's, 107 is P1's", () => {
    expect(EXTERNAL_MIGRATIONS).toEqual({
      runProcessor: "106_external_run_processor",
      pairing: "107_external_pairing_claims",
      checkFailed: "108_external_check_failed",
      keyBilling: "111_external_key_billing",
      connectionProduct: "125_external_connection_product",
      ownerChat: "126_external_owner_chat",
      deskTurns: "127_external_desk_turns",
      deskJobs: "133_external_desk_jobs",
    });
  });

  it("EXTERNAL: unset is off; {enabled}, {download} and the list {cloud} are read — the connector handed out only with enabled and download (review BLOCK 7), the list empty unless named (cloud-gate.test.ts); anything else is refused", () => {
    const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) };
    const read = (v?: string) => loadConfig({ ...base, ...(v === undefined ? {} : { EXTERNAL: v }) }).externalSwitch;
    expect(read()).toEqual({ enabled: false, download: false, cloud: [] });
    expect(read("")).toEqual({ enabled: false, download: false, cloud: [] });
    expect(read('{"enabled":true}')).toEqual({ enabled: true, download: false, cloud: [] });
    expect(read('{"enabled":true,"download":true}')).toEqual({ enabled: true, download: true, cloud: [] });
    expect([read('{"enabled":true}'), read('{"download":true}'), read('{"enabled":true,"download":true}')].map(connectorHandedOut)).toEqual([false, false, true]);
    expect(() => read('{"enabled":"yes"}')).toThrow(/EXTERNAL/);
    expect(() => read('{"enabled":true,"download":"yes"}')).toThrow(/EXTERNAL/);
    expect(() => read('{"enabled":true,"more":1}')).toThrow(/EXTERNAL/);
  });
});
