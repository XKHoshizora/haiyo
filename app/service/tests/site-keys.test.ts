import { describe, expect, it } from "vitest";
import { loadConfig, SERVICE_SECRET_VARIABLES } from "../src/config.ts";
import type { Queryable } from "../src/db.ts";
import { KeyUnreadableError, openKey, openSiteKey, sealKey, sealSiteKey } from "../src/providers/crypto.ts";
import { chatModelSlot, createSiteKeys, HOLD_MS, isServiceSecret, judgeSlot, keyNow, last4Of, siteKey, SITE_KEY_SLOT, siteKeyUses, storeSiteKey, variableSiteKey } from "../src/site-keys.ts";

/**
 * The site's keys for outside services (docs/design/2026-12-09-admin-external-services.md, revisions 2 and 3), without a database: the
 * sealing (bound to the slot), which uses — slots — a configuration has, and the lookup over a table read through a stand-in: a use's
 * own stored key, else the deployment variable its configuration names; uses that share a variable; the refusals; what an unreadable
 * row, a missing table, a late read and an old hold do. The commands, the page's read and every reader on a running app:
 * tests/admin-secrets.test.ts.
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
/** The two uses of `config()`: the one chat-model key (variable MODEL_KEY) and the judgement model's one channel (variable JUDGE_KEY). */
const M = "chat_models:1";
const J = "judge:1";

const STORED = "sk-stored-0123456789-AbCd";
const VARIABLE = "sk-variable-9876543210-WxYz";

/** A row of `site_secrets` as the database gives it: `name` is the slot. */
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

describe("sealing a site key (revision 2 §6; revision 3: bound to the slot)", () => {
  it("opens under its own slot and the secret it was sealed with, and under nothing else", () => {
    const sealed = sealSiteKey(STORED, SECRET, "image");
    expect(openSiteKey(sealed, SECRET, "image")).toBe(STORED);
    // Moved to another use's row: the slot is bound in.
    for (const other of ["image_edit", "web_search", "chat_models:1", "judge:1", "IMAGE", "image "]) expect(() => openSiteKey(sealed, SECRET, other), other).toThrow(KeyUnreadableError);
    // One channel's key does not open as the other's, nor one chat-model key as another.
    expect(() => openSiteKey(sealSiteKey(STORED, SECRET, "judge:1"), SECRET, "judge:2")).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(sealSiteKey(STORED, SECRET, "chat_models:1"), SECRET, "chat_models:11")).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(sealed, "q".repeat(32), "image")).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(sealed.subarray(0, sealed.length - 1), SECRET, "image")).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(Buffer.alloc(0), SECRET, "image")).toThrow(KeyUnreadableError);
  });

  it("is not a person's provider key, in either direction: another derived key and another layout version", () => {
    const person = { ownerId: "0d9a1a52-5f0b-4b0e-9a55-6d1d6a2f8f10", providerId: "7a0e2f6c-1f1e-4f43-8a39-0c8a53a0b7a2" };
    const theirs = sealKey(STORED, SECRET, person);
    expect(() => openSiteKey(theirs, SECRET, M)).toThrow(KeyUnreadableError);
    expect(() => openKey(sealSiteKey(STORED, SECRET, M), SECRET, person)).toThrow(KeyUnreadableError);
    // Even with the version byte made the site's, the key it was sealed under is another.
    const forged = Buffer.from(theirs);
    forged[0] = 1;
    expect(() => openSiteKey(forged, SECRET, M)).toThrow(KeyUnreadableError);
  });

  it("holds nothing of the key in the clear, and seals the same key differently each time", () => {
    const a = sealSiteKey(STORED, SECRET, M);
    const b = sealSiteKey(STORED, SECRET, M);
    expect(a.equals(b)).toBe(false);
    for (const sealed of [a, b]) {
      expect(sealed.includes(Buffer.from(STORED, "utf8"))).toBe(false);
      expect(sealed.includes(Buffer.from(STORED.slice(-4), "utf8"))).toBe(false);
    }
  });
});

describe("which uses the configuration has (revision 3: slots)", () => {
  it("one slot per distinct chat-model variable in the configuration's order, one per judgement channel, and image / image_edit / web_search once each is there", () => {
    expect(siteKeyUses(config())).toEqual([
      { slot: "chat_models:1", purpose: "chat_models", ordinal: 1, variable: "MODEL_KEY" },
      { slot: "judge:1", purpose: "judge", ordinal: 1, variable: "JUDGE_KEY" },
    ]);
    const models = [model, { ...model, id: "other", apiKeyEnv: "OTHER_KEY" }, { ...model, id: "deep", model: "deep-1" }];
    const full = config({
      // (Two models share MODEL_KEY — the first and the third: one slot, at the place of its first.)
      SITE_MODELS: JSON.stringify(models),
      // (Two channels naming ONE variable are two uses all the same: each may be given its own key.)
      JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }, { url: "https://judge-b.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }] }),
      TOOLS: JSON.stringify({ web: { enabled: true } }),
      IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://pictures.example.test/v1", apiKeyEnv: "IMAGE_KEY" } }),
    });
    expect(siteKeyUses(full)).toEqual([
      { slot: "chat_models:1", purpose: "chat_models", ordinal: 1, variable: "MODEL_KEY" },
      { slot: "chat_models:2", purpose: "chat_models", ordinal: 2, variable: "OTHER_KEY" },
      { slot: "judge:1", purpose: "judge", ordinal: 1, variable: "JUDGE_KEY" },
      { slot: "judge:2", purpose: "judge", ordinal: 2, variable: "JUDGE_KEY" },
      { slot: "image", purpose: "image", ordinal: 1, variable: "IMAGE_KEY" },
      { slot: "web_search", purpose: "web_search", ordinal: 1, variable: "WEB_SEARCH_API_KEY" },
    ]);
    // What a reader asks with: a model's slot is its VARIABLE's, a channel's is its place.
    expect(models.map((m) => chatModelSlot(models, m.apiKeyEnv))).toEqual(["chat_models:1", "chat_models:2", "chat_models:1"]);
    expect([judgeSlot(0), judgeSlot(1)]).toEqual(["judge:1", "judge:2"]);
    for (const use of siteKeyUses(full)) expect([use.slot, SITE_KEY_SLOT.test(use.slot)]).toEqual([use.slot, true]);
    expect(siteKeyUses(loadConfig(base))).toEqual([]);
    // Of a configuration given in part, the uses of the parts it has.
    expect(siteKeyUses({ siteModels: full.siteModels }).map((u) => u.slot)).toEqual(["chat_models:1", "chat_models:2"]);
    expect(siteKeyUses({})).toEqual([]);
  });

  it("a slot id is one of those shapes and nothing else", () => {
    for (const ok of ["chat_models:1", "chat_models:12", "judge:1", "judge:2", "image", "image_edit", "web_search"]) expect([ok, SITE_KEY_SLOT.test(ok)]).toEqual([ok, true]);
    for (const bad of ["", "chat_models", "chat_models:0", "chat_models:01", "chat_models:1000", "judge:", "judge:-1", "image:1", "web_search:1", "MODEL_KEY", "AUTH_SECRET", "image ", " image", "image\n", "IMAGE", "chat_models:1;x"]) {
      expect([bad, SITE_KEY_SLOT.test(bad)]).toEqual([bad, false]);
    }
  });

  it("every one of the service's own secrets is refused as a variable, in any case", () => {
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

describe("the lookup: the slot's stored key, else the deployment variable its configuration names", () => {
  it("an empty table changes nothing: every use is its variable, and a use without one has no key", async () => {
    const t = table([]);
    const keys = createSiteKeys({ db: t.db, config: config(), env: { MODEL_KEY: VARIABLE, JUDGE_KEY: "" } });
    await keys.reload();
    expect(keys.siteKey(M)).toBe(VARIABLE);
    expect(keys.siteKeyState(M)).toEqual({ source: "variable", last4: null, updatedAt: null });
    expect(keys.siteKey(J)).toBeNull();
    expect(keys.siteKeyState(J)).toEqual({ source: "none", last4: null, updatedAt: null });
    expect([keys.variableSet(M), keys.variableSet(J)]).toEqual([true, false]);
    // On a configuration that carries it, the readers' one function gives the same.
    expect(siteKey({ siteKeys: keys }, M)).toBe(VARIABLE);
  });

  it("a bare configuration (no lookup on it) reads the variable it names for the slot, and nothing for a slot it does not have", () => {
    const before = process.env.SITE_KEYS_TEST_BARE_KEY;
    process.env.SITE_KEYS_TEST_BARE_KEY = VARIABLE;
    try {
      const bare = { siteModels: [{ apiKeyEnv: "SITE_KEYS_TEST_UNSET_KEY" }, { apiKeyEnv: "SITE_KEYS_TEST_BARE_KEY" }] as never };
      expect(siteKey(bare, "chat_models:2")).toBe(VARIABLE);
      expect(siteKey(bare, "chat_models:1")).toBeNull();
      expect(siteKey(bare, "chat_models:3")).toBeNull();
      expect(siteKey(bare, "image")).toBeNull();
      // (A variable's name is not a slot: nothing is read by name.)
      expect(siteKey(bare, "SITE_KEYS_TEST_BARE_KEY")).toBeNull();
    } finally {
      if (before === undefined) delete process.env.SITE_KEYS_TEST_BARE_KEY;
      else process.env.SITE_KEYS_TEST_BARE_KEY = before;
    }
  });

  it("a stored value comes before the variable; the page is told its source, last four and time — never the key", async () => {
    const t = table([row(M, STORED), row(J, "short-key-1")]);
    const keys = createSiteKeys({ db: t.db, config: config(), env: { MODEL_KEY: VARIABLE } });
    await keys.reload();
    expect(keys.siteKey(M)).toBe(STORED);
    expect(keys.siteKeyState(M)).toEqual({ source: "table", last4: "AbCd", updatedAt: "2026-12-09T08:00:00.000Z" });
    expect(keys.siteKey(J)).toBe("short-key-1");
    // A key of under 12 characters shows none of itself.
    expect(keys.siteKeyState(J)).toEqual({ source: "table", last4: null, updatedAt: "2026-12-09T08:00:00.000Z" });
    expect(JSON.stringify([keys.siteKeyState(M), keys.siteKeyState(J), keys.uses()])).not.toContain(STORED);
  });

  it("three uses sharing one variable: a key stored on one changes that use alone, the others go on with the variable; cleared, it shares again", async () => {
    // A chat model, the judgement model's spare channel and the picture engine all name SHARED_KEY.
    const shared = config({
      SITE_MODELS: JSON.stringify([{ ...model, apiKeyEnv: "SHARED_KEY" }]),
      JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }, { url: "https://judge-b.example.test/v1/systemone", apiKeyEnv: "SHARED_KEY" }] }),
      IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://pictures.example.test/v1", apiKeyEnv: "SHARED_KEY" } }),
    });
    const t = table([]);
    const keys = createSiteKeys({ db: t.db, config: shared, env: { SHARED_KEY: VARIABLE, JUDGE_KEY: "sk-variable-JUDGE-main-0001" } });
    await keys.reload();
    const all = ["chat_models:1", "judge:1", "judge:2", "image"];
    expect(keys.uses().map((u) => u.slot)).toEqual(all);
    const now = () => all.map((slot) => [slot, keys.siteKey(slot), keys.siteKeyState(slot).source, keys.sharedWith(slot)]);

    expect(now()).toEqual([
      ["chat_models:1", VARIABLE, "variable", ["judge:2", "image"]],
      ["judge:1", "sk-variable-JUDGE-main-0001", "variable", []],
      ["judge:2", VARIABLE, "variable", ["chat_models:1", "image"]],
      ["image", VARIABLE, "variable", ["chat_models:1", "judge:2"]],
    ]);

    // 画图 is given its own key.
    const written = row("image", STORED);
    keys.stored({ name: written.name, sealed: written.sealed, last4: written.last4, updatedAt: written.updated_at });
    t.state.rows = [written];
    await keys.settle();
    expect(now()).toEqual([
      ["chat_models:1", VARIABLE, "variable", ["judge:2"]],
      ["judge:1", "sk-variable-JUDGE-main-0001", "variable", []],
      ["judge:2", VARIABLE, "variable", ["chat_models:1"]],
      ["image", STORED, "table", []],
    ]);

    // Cleared: back to the shared variable, and listed with the others again.
    keys.cleared("image");
    t.state.rows = [];
    await keys.settle();
    expect(now()[3]).toEqual(["image", VARIABLE, "variable", ["chat_models:1", "judge:2"]]);
    expect(now()[0]).toEqual(["chat_models:1", VARIABLE, "variable", ["judge:2", "image"]]);
  });

  it("sharing is said only of uses whose key IS the variable's now: not of one whose stored key cannot be opened, nor where the variable is unset", async () => {
    const shared = config({
      SITE_MODELS: JSON.stringify([{ ...model, apiKeyEnv: "SHARED_KEY" }]),
      JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "SHARED_KEY" }] }),
    });
    const unset = createSiteKeys({ db: table([]).db, config: shared, env: {} });
    await unset.reload();
    expect([unset.siteKeyState(M).source, unset.sharedWith(M), unset.sharedWith(J)]).toEqual(["none", [], []]);
    const broken = createSiteKeys({ db: table([row(J, STORED, { sealedFor: M })]).db, config: shared, env: { SHARED_KEY: VARIABLE } });
    await broken.reload();
    expect([broken.siteKeyState(J).source, broken.sharedWith(J), broken.sharedWith(M)]).toEqual(["unreadable", [], []]);
    expect(broken.sharedWith("image")).toEqual([]);
  });

  it("two judgement channels with different stored keys: each channel's lookup has its own", async () => {
    const two = config({ JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }, { url: "https://judge-b.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }] }) });
    const keys = createSiteKeys({ db: table([row("judge:1", "sk-stored-JUDGE-main-AAAA"), row("judge:2", "sk-stored-JUDGE-spare-BBBB")]).db, config: two, env: { JUDGE_KEY: VARIABLE } });
    await keys.reload();
    expect([keys.siteKey("judge:1"), keys.siteKey("judge:2")]).toEqual(["sk-stored-JUDGE-main-AAAA", "sk-stored-JUDGE-spare-BBBB"]);
    expect([keys.siteKeyState("judge:1").last4, keys.siteKeyState("judge:2").last4]).toEqual(["AAAA", "BBBB"]);
    // One cleared: that channel alone is the variable again.
    keys.cleared("judge:2");
    expect([keys.siteKey("judge:1"), keys.siteKey("judge:2")]).toEqual(["sk-stored-JUDGE-main-AAAA", VARIABLE]);
  });

  it("a slot the configuration does not have answers nothing — whatever the table or a variable holds — and a service secret's variable is never read", async () => {
    // A configuration made past `loadConfig` (which refuses it at start) that names AUTH_SECRET as a second model's key.
    const loaded = config();
    const bent = { ...loaded, siteModels: [...loaded.siteModels, { ...loaded.siteModels[0]!, id: "bent", apiKeyEnv: "AUTH_SECRET" }] };
    const t = table([row("image", STORED), row("chat_models:3", STORED), row("MODEL_KEY", STORED), row("judge:2", STORED)]);
    const keys = createSiteKeys({ db: t.db, config: bent, env: { AUTH_SECRET: "the-service-secret", MODEL_KEY: VARIABLE, IMAGE_KEY: VARIABLE, DATABASE_URL: "postgres://x/y" } });
    await keys.reload();
    // Slots outside this configuration (no picture engine, one channel, two chat-model keys), and names that are no slot at all.
    for (const slot of ["image", "image_edit", "web_search", "chat_models:3", "judge:2", "MODEL_KEY", "AUTH_SECRET", "DATABASE_URL", ""]) {
      expect([slot, keys.siteKey(slot), keys.allowed(slot), keys.variableSet(slot), keys.sharedWith(slot)]).toEqual([slot, null, false, false, []]);
      expect(keys.siteKeyState(slot)).toEqual({ source: "none", last4: null, updatedAt: null });
    }
    expect(keys.allowed(M)).toBe(true);
    expect(keys.siteKey(M)).toBe(VARIABLE);
    // The slot whose variable is the service's own secret: that variable is not read, so it has no key.
    expect([keys.siteKey("chat_models:2"), keys.siteKeyState("chat_models:2").source, keys.variableSet("chat_models:2")]).toEqual([null, "none", false]);
  });

  it("a stored value that cannot be opened reads as no key — the variable is NOT used in its place — and nothing throws", async () => {
    const person = { ownerId: "0d9a1a52-5f0b-4b0e-9a55-6d1d6a2f8f10", providerId: "7a0e2f6c-1f1e-4f43-8a39-0c8a53a0b7a2" };
    const cases: Row[] = [
      // Sealed for another slot and moved here.
      row(M, STORED, { sealedFor: J }),
      // Sealed for the variable's name (as before revision 3), not for the slot.
      row(M, STORED, { sealedFor: "MODEL_KEY" }),
      // Sealed under another PROVIDER_KEY_SECRET.
      row(M, STORED, { secret: "q".repeat(32) }),
      // A person's sealed provider key put in this table.
      { ...row(M, STORED), sealed: sealKey(STORED, SECRET, person) },
      { ...row(M, STORED), sealed: Buffer.from("not a sealed value") },
    ];
    for (const bad of cases) {
      const keys = createSiteKeys({ db: table([bad]).db, config: config(), env: { MODEL_KEY: VARIABLE } });
      await keys.reload();
      expect(keys.siteKey(M)).toBeNull();
      expect(keys.siteKeyState(M)).toEqual({ source: "unreadable", last4: null, updatedAt: "2026-12-09T08:00:00.000Z" });
    }
  });

  it("a schema without the table yet reads as empty; any other failure of the first read is the caller's", async () => {
    const missing = table(() => Promise.reject(Object.assign(new Error('relation "site_secrets" does not exist'), { code: "42P01" })));
    const keys = createSiteKeys({ db: missing.db, config: config(), env: { MODEL_KEY: VARIABLE } });
    await keys.reload();
    expect(keys.siteKey(M)).toBe(VARIABLE);
    const down = table(() => Promise.reject(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" })));
    await expect(createSiteKeys({ db: down.db, config: config(), env: {} }).reload()).rejects.toThrow("connection refused");
  });

  it("a write is live for the next lookup, and a read that began before it does not put the older rows back", async () => {
    let release: (rows: Row[]) => void = () => {};
    const t = table(() => new Promise<Row[]>((resolve) => (release = resolve)));
    const keys = createSiteKeys({ db: t.db, config: config(), env: { MODEL_KEY: VARIABLE } });
    const reading = keys.reload();
    // (The read is under way and will find the table empty.) Meanwhile a `secret.set` commits:
    const written = row(M, STORED);
    keys.stored({ name: written.name, sealed: written.sealed, last4: written.last4, updatedAt: written.updated_at });
    t.state.rows = [written];
    release([]);
    await reading;
    expect(keys.siteKey(M)).toBe(STORED);
    expect(keys.siteKeyState(M).source).toBe("table");
    // And a `secret.clear`: the variable again, at once.
    t.state.rows = [];
    keys.cleared(M);
    expect(keys.siteKey(M)).toBe(VARIABLE);
  });

  it("a hold that has grown old is read again in the background: a lookup never waits, and a row changed from outside is noticed", async () => {
    let at = 1_000_000;
    const t = table([]);
    const keys = createSiteKeys({ db: t.db, config: config(), env: { MODEL_KEY: VARIABLE }, now: () => at });
    await keys.reload();
    expect(t.state.reads).toBe(1);
    // Within the hold: no read, however many lookups.
    at += HOLD_MS - 1;
    for (let i = 0; i < 5; i += 1) expect(keys.siteKey(M)).toBe(VARIABLE);
    expect(t.state.reads).toBe(1);
    // A row put there from outside (a restore). Past the hold, the lookup answers from what is held and has the table read again.
    t.state.rows = [row(M, STORED)];
    at += 1;
    expect(keys.siteKey(M)).toBe(VARIABLE);
    await keys.reload();
    expect(t.state.reads).toBe(2);
    expect(keys.siteKey(M)).toBe(STORED);
  });

  it("a later read that fails keeps the rows held, and its one line says a code — no slot, no variable, no value", async () => {
    let at = 1_000_000;
    const said: string[] = [];
    const t = table([row(M, STORED)]);
    const keys = createSiteKeys({ db: t.db, config: config(), env: {}, now: () => at, log: { warn: (details, msg) => void said.push(JSON.stringify({ details, msg })) } });
    await keys.reload();
    t.state.rows = () => Promise.reject(Object.assign(new Error(`could not read ${STORED}`), { code: "57014" }));
    at += HOLD_MS;
    expect(keys.siteKey(M)).toBe(STORED);
    await keys.reload().catch(() => {});
    await new Promise((r) => setImmediate(r));
    expect(keys.siteKey(M)).toBe(STORED);
    expect(said).toHaveLength(1);
    expect(JSON.parse(said[0]!).details).toEqual({ metric: "site_keys_read_failed", code: "57014" });
    expect(said.join("")).not.toContain(STORED);
    expect(said.join("")).not.toContain("MODEL_KEY");
    expect(said.join("")).not.toContain(M);
  });
});

describe("storing a key", () => {
  it("is written under the slot and sealed for it", async () => {
    const seen: unknown[][] = [];
    const t = {
      query: async (_text: string, params: unknown[]) => {
        seen.push(params);
        return { rows: [{ updated_at: new Date("2026-12-10T08:00:00.000Z") }], rowCount: 1 };
      },
    } as unknown as Queryable;
    const stored = await storeSiteKey(t, SECRET, { slot: "judge:2", value: STORED, auditId: "7" });
    expect(stored).toMatchObject({ name: "judge:2", last4: "AbCd", updatedAt: new Date("2026-12-10T08:00:00.000Z") });
    expect([seen[0]![0], seen[0]![2], seen[0]![3]]).toEqual(["judge:2", "AbCd", "7"]);
    expect(openSiteKey(stored.sealed, SECRET, "judge:2")).toBe(STORED);
    expect(() => openSiteKey(stored.sealed, SECRET, "judge:1")).toThrow(KeyUnreadableError);
  });

  it("a database error is passed on as its code alone: what the database quotes of the refused row goes no further", async () => {
    const t = {
      query: async (_text: string, params: unknown[]) => {
        throw Object.assign(new Error(`Failing row contains (${String(params[0])}, ${(params[1] as Buffer).toString("hex")}, ${String(params[2])}).`), { code: "23514" });
      },
    } as unknown as Queryable;
    const err = await storeSiteKey(t, SECRET, { slot: M, value: STORED, auditId: "1" }).catch((e: unknown) => e as Error);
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
