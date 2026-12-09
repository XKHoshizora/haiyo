import { describe, expect, it } from "vitest";
import { loadConfig, SERVICE_SECRET_VARIABLES } from "../src/config.ts";
import type { Queryable } from "../src/db.ts";
import { KeyUnreadableError, openKey, openSiteKey, sealKey, sealSiteKey } from "../src/providers/crypto.ts";
import { createSiteKeys, HOLD_MS, isServiceSecret, keyNow, last4Of, siteKey, siteKeyUses, storeSiteKey, variableSiteKey } from "../src/site-keys.ts";

/**
 * The site's keys for outside services (docs/design/2026-12-09-admin-external-services.md, revision 2), without a database: the sealing
 * (§6), which names the configuration uses, and the lookup over a table read through a stand-in — the table's value, else the
 * deployment variable; the refusals (§4); what an unreadable row, a missing table, a late read and an old hold do. The commands, the
 * page's read and every reader on a running app: tests/admin-secrets.test.ts.
 */
const SECRET = "p".repeat(32);
const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: SECRET };
const model = {
  id: "fast",
  label: "Fast",
  tier: "free",
  protocol: "openai_chat",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "MODEL_KEY",
  model: "fast-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 3,
  maxOutputTokens: 2048,
  contextTokens: 32000,
  vision: false,
  pdf: false,
  reasoning: ["low", "high"],
};
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }] };
const config = (extra: Record<string, string> = {}) => loadConfig({ ...base, SITE_MODELS: JSON.stringify([model]), JUDGE: JSON.stringify(JUDGE), ...extra });

const STORED = "sk-stored-0123456789-AbCd";
const VARIABLE = "sk-variable-9876543210-WxYz";

/** A row of `site_secrets` as the database gives it. */
const row = (name: string, value: string, o: { sealedFor?: string; secret?: string } = {}) => ({
  name,
  sealed: sealSiteKey(value, o.secret ?? SECRET, o.sealedFor ?? name),
  last4: last4Of(value),
  updated_at: new Date("2026-12-09T08:00:00.000Z"),
});
type Row = ReturnType<typeof row>;

/** The table, read through a stand-in: `rows` is what the next read finds (a function may throw, or wait). */
function table(rows: Row[] | (() => Promise<Row[]>)) {
  const state = { rows, reads: 0 };
  const db = {
    query: async () => {
      state.reads += 1;
      const found = typeof state.rows === "function" ? await state.rows() : state.rows;
      return { rows: found, rowCount: found.length };
    },
  } as unknown as Queryable;
  return { db, state };
}

describe("sealing a site key (revision 2 §6)", () => {
  it("opens under its own name and the secret it was sealed with, and under nothing else", () => {
    const sealed = sealSiteKey(STORED, SECRET, "MODEL_KEY");
    expect(openSiteKey(sealed, SECRET, "MODEL_KEY")).toBe(STORED);
    // Moved to another row of the table: the name is bound in.
    expect(() => openSiteKey(sealed, SECRET, "JUDGE_KEY")).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(sealed, SECRET, "model_key")).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(sealed, "q".repeat(32), "MODEL_KEY")).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(sealed.subarray(0, sealed.length - 1), SECRET, "MODEL_KEY")).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(Buffer.alloc(0), SECRET, "MODEL_KEY")).toThrow(KeyUnreadableError);
  });

  it("is not a person's provider key, in either direction: another derived key and another layout version", () => {
    const person = { ownerId: "0d9a1a52-5f0b-4b0e-9a55-6d1d6a2f8f10", providerId: "7a0e2f6c-1f1e-4f43-8a39-0c8a53a0b7a2" };
    const theirs = sealKey(STORED, SECRET, person);
    expect(() => openSiteKey(theirs, SECRET, "MODEL_KEY")).toThrow(KeyUnreadableError);
    expect(() => openKey(sealSiteKey(STORED, SECRET, "MODEL_KEY"), SECRET, person)).toThrow(KeyUnreadableError);
    // Even with the version byte made the site's, the key it was sealed under is another.
    const forged = Buffer.from(theirs);
    forged[0] = 1;
    expect(() => openSiteKey(forged, SECRET, "MODEL_KEY")).toThrow(KeyUnreadableError);
  });

  it("holds nothing of the key in the clear, and seals the same key differently each time", () => {
    const a = sealSiteKey(STORED, SECRET, "MODEL_KEY");
    const b = sealSiteKey(STORED, SECRET, "MODEL_KEY");
    expect(a.equals(b)).toBe(false);
    for (const sealed of [a, b]) {
      expect(sealed.includes(Buffer.from(STORED, "utf8"))).toBe(false);
      expect(sealed.includes(Buffer.from(STORED.slice(-4), "utf8"))).toBe(false);
    }
  });
});

describe("which keys the configuration names", () => {
  it("lists each (purpose, name) once, in the page's order; the web search's only while it is on, a picture engine's only once it is named", () => {
    expect(siteKeyUses(config())).toEqual([
      { purpose: "chat_models", name: "MODEL_KEY" },
      { purpose: "judge", name: "JUDGE_KEY" },
    ]);
    const full = config({
      SITE_MODELS: JSON.stringify([model, { ...model, id: "deep", model: "deep-1" }, { ...model, id: "other", apiKeyEnv: "OTHER_KEY" }]),
      TOOLS: JSON.stringify({ web: { enabled: true } }),
      IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://pictures.example.test/v1", apiKeyEnv: "IMAGE_KEY" } }),
    });
    expect(siteKeyUses(full)).toEqual([
      { purpose: "chat_models", name: "MODEL_KEY" },
      { purpose: "chat_models", name: "OTHER_KEY" },
      { purpose: "judge", name: "JUDGE_KEY" },
      { purpose: "image", name: "IMAGE_KEY" },
      { purpose: "web_search", name: "WEB_SEARCH_API_KEY" },
    ]);
    expect(siteKeyUses(loadConfig(base))).toEqual([]);
  });

  it("every one of the service's own secrets is refused as a name, in any case", () => {
    for (const own of SERVICE_SECRET_VARIABLES) {
      expect([own, isServiceSecret(own), isServiceSecret(own.toLowerCase())]).toEqual([own, true, true]);
      expect(variableSiteKey(own, { [own]: "its-value" })).toBeNull();
    }
    expect(isServiceSecret("MODEL_KEY")).toBe(false);
    expect(variableSiteKey("MODEL_KEY", { MODEL_KEY: VARIABLE })).toBe(VARIABLE);
    expect(variableSiteKey("MODEL_KEY", { MODEL_KEY: "" })).toBeNull();
    expect(variableSiteKey("MODEL_KEY", {})).toBeNull();
  });

  it("the last four characters are kept only of a key of 12 or more", () => {
    expect(last4Of("12345678901")).toBeNull();
    expect(last4Of("123456789012")).toBe("9012");
    expect(last4Of(STORED)).toBe("AbCd");
  });

  it("a key source is read when asked, without the white space around it; nothing or white space alone is no key", () => {
    let now: string | null = " first ";
    const source = () => now;
    expect(keyNow(source)).toBe("first");
    now = "second";
    expect(keyNow(source)).toBe("second");
    now = null;
    expect(keyNow(source)).toBeNull();
    expect(keyNow("  ")).toBeNull();
    expect(keyNow("given")).toBe("given");
  });
});

describe("the lookup: the table's value, else the deployment variable", () => {
  it("an empty table changes nothing: every name is its variable, and a name without one has no key", async () => {
    const t = table([]);
    const keys = createSiteKeys({ db: t.db, config: config(), env: { MODEL_KEY: VARIABLE, JUDGE_KEY: "" } });
    await keys.reload();
    expect(keys.siteKey("MODEL_KEY")).toBe(VARIABLE);
    expect(keys.siteKeyState("MODEL_KEY")).toEqual({ source: "variable", last4: null, updatedAt: null });
    expect(keys.siteKey("JUDGE_KEY")).toBeNull();
    expect(keys.siteKeyState("JUDGE_KEY")).toEqual({ source: "none", last4: null, updatedAt: null });
    expect([keys.variableSet("MODEL_KEY"), keys.variableSet("JUDGE_KEY")]).toEqual([true, false]);
    // On a configuration that carries it, the readers' one function gives the same; a bare configuration reads the process's variable.
    expect(siteKey({ siteKeys: keys }, "MODEL_KEY")).toBe(VARIABLE);
  });

  it("a stored value comes before the variable; the page is told its source, last four and time — never the key", async () => {
    const t = table([row("MODEL_KEY", STORED), row("JUDGE_KEY", "short-key-1")]);
    const keys = createSiteKeys({ db: t.db, config: config(), env: { MODEL_KEY: VARIABLE } });
    await keys.reload();
    expect(keys.siteKey("MODEL_KEY")).toBe(STORED);
    expect(keys.siteKeyState("MODEL_KEY")).toEqual({ source: "table", last4: "AbCd", updatedAt: "2026-12-09T08:00:00.000Z" });
    expect(keys.siteKey("JUDGE_KEY")).toBe("short-key-1");
    // A key of under 12 characters shows none of itself.
    expect(keys.siteKeyState("JUDGE_KEY")).toEqual({ source: "table", last4: null, updatedAt: "2026-12-09T08:00:00.000Z" });
    expect(JSON.stringify([keys.siteKeyState("MODEL_KEY"), keys.siteKeyState("JUDGE_KEY"), keys.uses()])).not.toContain(STORED);
  });

  it("refuses a name the configuration does not use and one of the service's own secrets — whichever source would answer", async () => {
    // A configuration made past `loadConfig` (which refuses it at start) that names AUTH_SECRET as a model's key.
    const loaded = config();
    const bent = { ...loaded, siteModels: [...loaded.siteModels, { ...loaded.siteModels[0]!, id: "bent", apiKeyEnv: "AUTH_SECRET" }] };
    const t = table([row("AUTH_SECRET", STORED), row("UNUSED_KEY", STORED), row("MODEL_KEY", STORED)]);
    const keys = createSiteKeys({ db: t.db, config: bent, env: { AUTH_SECRET: "the-service-secret", UNUSED_KEY: VARIABLE, DATABASE_URL: "postgres://x/y" } });
    await keys.reload();
    for (const name of ["AUTH_SECRET", "UNUSED_KEY", "DATABASE_URL", "auth_secret", ""]) {
      expect([name, keys.siteKey(name), keys.allowed(name), keys.variableSet(name)]).toEqual([name, null, false, false]);
      expect(keys.siteKeyState(name)).toEqual({ source: "none", last4: null, updatedAt: null });
    }
    expect(keys.allowed("MODEL_KEY")).toBe(true);
    expect(keys.siteKey("MODEL_KEY")).toBe(STORED);
  });

  it("a stored value that cannot be opened reads as no key — the variable is NOT used in its place — and nothing throws", async () => {
    const person = { ownerId: "0d9a1a52-5f0b-4b0e-9a55-6d1d6a2f8f10", providerId: "7a0e2f6c-1f1e-4f43-8a39-0c8a53a0b7a2" };
    const cases: Row[] = [
      // Sealed for another row and moved here.
      row("MODEL_KEY", STORED, { sealedFor: "JUDGE_KEY" }),
      // Sealed under another PROVIDER_KEY_SECRET.
      row("MODEL_KEY", STORED, { secret: "q".repeat(32) }),
      // A person's sealed provider key put in this table.
      { ...row("MODEL_KEY", STORED), sealed: sealKey(STORED, SECRET, person) },
      { ...row("MODEL_KEY", STORED), sealed: Buffer.from("not a sealed value") },
    ];
    for (const bad of cases) {
      const keys = createSiteKeys({ db: table([bad]).db, config: config(), env: { MODEL_KEY: VARIABLE } });
      await keys.reload();
      expect(keys.siteKey("MODEL_KEY")).toBeNull();
      expect(keys.siteKeyState("MODEL_KEY")).toEqual({ source: "unreadable", last4: null, updatedAt: "2026-12-09T08:00:00.000Z" });
    }
  });

  it("a schema without the table yet reads as empty; any other failure of the first read is the caller's", async () => {
    const missing = table(() => Promise.reject(Object.assign(new Error('relation "site_secrets" does not exist'), { code: "42P01" })));
    const keys = createSiteKeys({ db: missing.db, config: config(), env: { MODEL_KEY: VARIABLE } });
    await keys.reload();
    expect(keys.siteKey("MODEL_KEY")).toBe(VARIABLE);
    const down = table(() => Promise.reject(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" })));
    await expect(createSiteKeys({ db: down.db, config: config(), env: {} }).reload()).rejects.toThrow("connection refused");
  });

  it("a write is live for the next lookup, and a read that began before it does not put the older rows back", async () => {
    let release: (rows: Row[]) => void = () => {};
    const t = table(() => new Promise<Row[]>((resolve) => (release = resolve)));
    const keys = createSiteKeys({ db: t.db, config: config(), env: { MODEL_KEY: VARIABLE } });
    const reading = keys.reload();
    // (The read is under way and will find the table empty.) Meanwhile a `secret.set` commits:
    const written = row("MODEL_KEY", STORED);
    keys.stored({ name: written.name, sealed: written.sealed, last4: written.last4, updatedAt: written.updated_at });
    t.state.rows = [written];
    release([]);
    await reading;
    expect(keys.siteKey("MODEL_KEY")).toBe(STORED);
    expect(keys.siteKeyState("MODEL_KEY").source).toBe("table");
    // And a `secret.clear`: the variable again, at once.
    t.state.rows = [];
    keys.cleared("MODEL_KEY");
    expect(keys.siteKey("MODEL_KEY")).toBe(VARIABLE);
  });

  it("a hold that has grown old is read again in the background: a lookup never waits, and a row changed from outside is noticed", async () => {
    let at = 1_000_000;
    const t = table([]);
    const keys = createSiteKeys({ db: t.db, config: config(), env: { MODEL_KEY: VARIABLE }, now: () => at });
    await keys.reload();
    expect(t.state.reads).toBe(1);
    // Within the hold: no read, however many lookups.
    at += HOLD_MS - 1;
    for (let i = 0; i < 5; i += 1) expect(keys.siteKey("MODEL_KEY")).toBe(VARIABLE);
    expect(t.state.reads).toBe(1);
    // A row put there from outside (a restore). Past the hold, the lookup answers from what is held and has the table read again.
    t.state.rows = [row("MODEL_KEY", STORED)];
    at += 1;
    expect(keys.siteKey("MODEL_KEY")).toBe(VARIABLE);
    await keys.reload();
    expect(t.state.reads).toBe(2);
    expect(keys.siteKey("MODEL_KEY")).toBe(STORED);
  });

  it("a later read that fails keeps the rows held, and its one line says a code — no name, no value", async () => {
    let at = 1_000_000;
    const said: string[] = [];
    const t = table([row("MODEL_KEY", STORED)]);
    const keys = createSiteKeys({ db: t.db, config: config(), env: {}, now: () => at, log: { warn: (details, msg) => void said.push(JSON.stringify({ details, msg })) } });
    await keys.reload();
    t.state.rows = () => Promise.reject(Object.assign(new Error(`could not read ${STORED}`), { code: "57014" }));
    at += HOLD_MS;
    expect(keys.siteKey("MODEL_KEY")).toBe(STORED);
    await keys.reload().catch(() => {});
    await new Promise((r) => setImmediate(r));
    expect(keys.siteKey("MODEL_KEY")).toBe(STORED);
    expect(said).toHaveLength(1);
    expect(JSON.parse(said[0]!).details).toEqual({ metric: "site_keys_read_failed", code: "57014" });
    expect(said.join("")).not.toContain(STORED);
    expect(said.join("")).not.toContain("MODEL_KEY");
  });
});

describe("storing a key", () => {
  it("a database error is passed on as its code alone: what the database quotes of the refused row goes no further", async () => {
    const t = {
      query: async (_text: string, params: unknown[]) => {
        throw Object.assign(new Error(`Failing row contains (${String(params[0])}, ${(params[1] as Buffer).toString("hex")}, ${String(params[2])}).`), { code: "23514" });
      },
    } as unknown as Queryable;
    const err = await storeSiteKey(t, SECRET, { name: "MODEL_KEY", value: STORED, auditId: "1" }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("the site key could not be stored (database error 23514)");
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain("AbCd");
  });
});

describe("review fixes (extsvc-code-review-codex.md)", () => {
  it("the database password's variable is one of the service's own, and a variable of white space alone is no key", () => {
    expect(variableSiteKey("PGPASSWORD", { PGPASSWORD: "database-password" })).toBeNull();
    expect(variableSiteKey("pgpassword", { pgpassword: "database-password" })).toBeNull();
    expect(variableSiteKey("SOME_VENDOR_KEY", { SOME_VENDOR_KEY: "   " })).toBeNull();
    expect(variableSiteKey("SOME_VENDOR_KEY", { SOME_VENDOR_KEY: "k-live" })).toBe("k-live");
  });
});
