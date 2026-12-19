import { generateKeyPairSync } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { loadConfig, SERVICE_SECRET_VARIABLES } from "../src/config.ts";
import type { Queryable } from "../src/db.ts";
import { KeyUnreadableError, openKey, openSiteKey, sealKey, sealSiteKey } from "../src/providers/crypto.ts";
import { checkPushPair, pushPairOf, pushPairValue } from "../src/push/credential.ts";
import { createSiteKeys, HOLD_MS, isServiceSecret, isSiteKeySlot, judgeSlots, keyNow, last4Of, MAIL_KEY_VARIABLE, siteKey, siteKeyUses, storeSiteKey, useVariableKey, variableSiteKey } from "../src/site-keys.ts";
import { chatModelSlot } from "../src/site-key-slots.ts";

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
const M = "chat_models:MODEL_KEY";
const J = "judge:judge.example.test";
/** The channels of the configurations below that have two: a slot is its channel's HOST (revision 3b), wherever the channel stands. */
const JA = "judge:judge-a.example.test";
const JB = "judge:judge-b.example.test";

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
    for (const other of ["image_edit", "web_search", M, J, "IMAGE", "image "]) expect(() => openSiteKey(sealed, SECRET, other), other).toThrow(KeyUnreadableError);
    // One channel's key does not open as the other's, nor one chat-model key as another.
    expect(() => openSiteKey(sealSiteKey(STORED, SECRET, JA), SECRET, JB)).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(sealSiteKey(STORED, SECRET, J), SECRET, `${J}:2`)).toThrow(KeyUnreadableError);
    expect(() => openSiteKey(sealSiteKey(STORED, SECRET, M), SECRET, `${M}_2`)).toThrow(KeyUnreadableError);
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

describe("which uses the configuration has (revision 3: slots; 3b: their ids are stable)", () => {
  it("a site that withdrew drawing offers neither picture slot for a change, even with both engines still configured", () => {
    const { images } = config({
      IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://example.test/v1", apiKeyEnv: "MODEL_KEY" }, edit: { engine: "gemini", apiKeyEnv: "MODEL_KEY" } }),
    });
    expect(siteKeyUses({ images }).map((u) => u.slot)).toEqual(["image", "image_edit"]);
    const off = { images: { ...images, enabled: false } };
    expect(siteKeyUses(off).length).toBe(0);
    expect(siteKey(off, "image") === null).toBe(true);
    expect(siteKey(off, "image_edit") === null).toBe(true);
  });

  it("one slot per distinct chat-model variable (its id the variable's name), one per judgement channel (its id the channel's host), and image / image_edit / web_search once each is there", () => {
    expect(siteKeyUses(config())).toEqual([
      { slot: M, purpose: "chat_models", ordinal: 1, variable: "MODEL_KEY" },
      { slot: J, purpose: "judge", ordinal: 1, variable: "JUDGE_KEY" },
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
      { slot: "chat_models:MODEL_KEY", purpose: "chat_models", ordinal: 1, variable: "MODEL_KEY" },
      { slot: "chat_models:OTHER_KEY", purpose: "chat_models", ordinal: 2, variable: "OTHER_KEY" },
      { slot: "judge:judge-a.example.test", purpose: "judge", ordinal: 1, variable: "JUDGE_KEY" },
      { slot: "judge:judge-b.example.test", purpose: "judge", ordinal: 2, variable: "JUDGE_KEY" },
      { slot: "image", purpose: "image", ordinal: 1, variable: "IMAGE_KEY" },
      { slot: "web_search", purpose: "web_search", ordinal: 1, variable: "WEB_SEARCH_API_KEY" },
    ]);
    // What a reader asks with: a model's slot is its VARIABLE's, a channel's is its host's.
    expect(models.map((m) => chatModelSlot(m.apiKeyEnv))).toEqual(["chat_models:MODEL_KEY", "chat_models:OTHER_KEY", "chat_models:MODEL_KEY"]);
    expect(judgeSlots(full.judge!.channels)).toEqual([JA, JB]);
    for (const use of siteKeyUses(full)) expect([use.slot, isSiteKeySlot(use.slot)]).toEqual([use.slot, true]);
    expect(siteKeyUses(loadConfig(base))).toEqual([]);
    // Of a configuration given in part, the uses of the parts it has.
    expect(siteKeyUses({ siteModels: full.siteModels }).map((u) => u.slot)).toEqual(["chat_models:MODEL_KEY", "chat_models:OTHER_KEY"]);
    expect(siteKeyUses({})).toEqual([]);
  });

  it("the mail's use is there while mail is delivered (MAIL_MODE=resend), last, its variable RESEND_API_KEY; not while it is only written (outbox)", () => {
    const resend = { MAIL_MODE: "resend", MAIL_FROM: "Haiyo <no-reply@mail.example>" };
    expect(siteKeyUses(config(resend)).map((u) => u.slot)).toEqual([M, J, "mail"]);
    expect(siteKeyUses(config(resend)).at(-1)).toEqual({ slot: "mail", purpose: "mail", ordinal: 1, variable: "RESEND_API_KEY" });
    expect(MAIL_KEY_VARIABLE).toBe("RESEND_API_KEY");
    expect(siteKeyUses(loadConfig({ ...base, ...resend }))).toEqual([{ slot: "mail", purpose: "mail", ordinal: 1, variable: "RESEND_API_KEY" }]);
    expect(siteKeyUses(config()).some((u) => u.purpose === "mail")).toBe(false);
    expect(siteKeyUses(config({ RESEND_API_KEY: "re_set_but_outbox_00000" })).some((u) => u.purpose === "mail")).toBe(false);
    // Of a configuration given in part: the mail's while it has `mailMode`.
    expect(siteKeyUses({ mailMode: "resend" })).toEqual([{ slot: "mail", purpose: "mail", ordinal: 1, variable: "RESEND_API_KEY" }]);
    expect(isSiteKeySlot("mail")).toBe(true);
  });

  it("a judgement channel's id is its host in lower case, whatever the rest of its address; a later channel on the same host is :2, :3 in order", () => {
    const at = (...urls: string[]) => judgeSlots(urls.map((url) => ({ url })));
    expect(at("https://Judge.Example.TEST:8443/v1/systemone?x=1")).toEqual(["judge:judge.example.test"]);
    expect(at("https://one.example.test/a", "https://two.example.test/a", "https://one.example.test/b", "https://ONE.example.test/c")).toEqual([
      "judge:one.example.test",
      "judge:two.example.test",
      "judge:one.example.test:2",
      "judge:one.example.test:3",
    ]);
    expect(at("http://127.0.0.1:4010/j", "http://127.0.0.1:4011/j")).toEqual(["judge:127.0.0.1", "judge:127.0.0.1:2"]);
    for (const slot of at("https://one.example.test/a", "https://one.example.test/b", "http://127.0.0.1:4010/j")) expect([slot, isSiteKeySlot(slot)]).toEqual([slot, true]);
    // What cannot be an id: no address at all, and a bracketed IPv6 address (an audit row's token has no brackets). Start-up refuses both.
    for (const slot of at("not an address", "https://[::1]:8443/j")) expect([slot, isSiteKeySlot(slot)]).toEqual([slot, false]);
  });

  it("a slot id is one of those shapes, at most 64 characters, and nothing else", () => {
    const ok = ["chat_models:MODEL_KEY", "chat_models:_k", "chat_models:a1", `chat_models:${"K".repeat(52)}`, "judge:judge.example.test", "judge:127.0.0.1", "judge:a", "judge:judge.example.test:2", "judge:a:99", `judge:${"h".repeat(55)}:12`, "image", "image_edit", "web_search", "mail"];
    for (const slot of ok) expect([slot, isSiteKeySlot(slot)]).toEqual([slot, true]);
    const bad = [
      "",
      "chat_models",
      "chat_models:",
      // (The ids of revision 3, by position, are none now: a variable's name does not begin with a digit.)
      "chat_models:1",
      "chat_models:MODEL-KEY",
      "chat_models:MODEL_KEY;x",
      "chat_models:MODEL_KEY:2",
      `chat_models:${"K".repeat(53)}`,
      "judge",
      "judge:",
      "judge:Judge.example.test",
      "judge:judge.example.test#2",
      "judge:judge.example.test:0",
      "judge:judge.example.test:02",
      "judge:judge.example.test:100",
      "judge:judge.example.test:",
      "judge:[::1]",
      "judge:a/b",
      `judge:${"h".repeat(59)}`,
      "image:1",
      "web_search:1",
      "MODEL_KEY",
      "AUTH_SECRET",
      "image ",
      " image",
      "image\n",
      "IMAGE",
      "mail:1",
      "MAIL",
      "mail ",
      "RESEND_API_KEY",
      "chat_models:RESEND_API_KEY:2",
    ];
    for (const slot of bad) expect([slot, isSiteKeySlot(slot)]).toEqual([slot, false]);
  });

  it("start-up refuses a configuration whose slot id would not fit: a model's key variable of over 52 characters, a channel whose host cannot be an id", () => {
    const named = (apiKeyEnv: string) => () => config({ SITE_MODELS: JSON.stringify([{ ...model, apiKeyEnv }]) });
    expect(named("K".repeat(52))).not.toThrow();
    expect(named("K".repeat(53))).toThrow(/SITE_MODELS: model "fast" has an apiKeyEnv of 53 characters; a model's key variable may have at most 52/);
    const channel = (url: string) => () => config({ JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }, { url, apiKeyEnv: "JUDGE_KEY" }] }) });
    expect(channel(`https://${"h".repeat(51)}.test/v1`)).not.toThrow();
    // (A host name still, of 65 characters; `judge:` and it are 71.)
    expect(channel(`https://${"h".repeat(60)}.test/v1`)).toThrow(/JUDGE: channel 2 has a host its key cannot be kept under in the back office/);
    // Two channels on one host are two slots, and that is allowed.
    expect(channel("https://judge.example.test/v2/systemone")).not.toThrow();
  });

  it("reordering the site models and swapping the two judgement channels leaves every stored key with the same service; only `ordinal` follows the position", async () => {
    const other = { ...model, id: "other", apiKeyEnv: "OTHER_KEY", baseUrl: "https://other.example.test/v1" };
    const a = { url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" };
    const b = { url: "https://judge-b.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" };
    const before = config({ SITE_MODELS: JSON.stringify([model, other]), JUDGE: JSON.stringify({ model: "jev-1", channels: [a, b] }) });
    const after = config({ SITE_MODELS: JSON.stringify([other, model]), JUDGE: JSON.stringify({ model: "jev-1", channels: [b, a] }) });
    // One key typed for each service, each different, stored once: the table is the same before and after the configuration changes.
    const typed = { fast: "sk-stored-for-FAST-gateway-0001", other: "sk-stored-for-OTHER-gateway-0002", a: "sk-stored-for-JUDGE-A-0003", b: "sk-stored-for-JUDGE-B-0004" };
    const t = table([row("chat_models:MODEL_KEY", typed.fast), row("chat_models:OTHER_KEY", typed.other), row(JA, typed.a), row(JB, typed.b)]);
    const env = { MODEL_KEY: VARIABLE, OTHER_KEY: VARIABLE, JUDGE_KEY: VARIABLE };

    /** What each SERVICE is called with under `c`, asked as its readers ask: a model by its variable's slot, a channel by the slot `judgeSlots` gives its place (src/judge/client.ts). */
    const called = async (c: ReturnType<typeof config>) => {
      const keys = createSiteKeys({ db: t.db, config: c, env });
      await keys.reload();
      const channelSlots = judgeSlots(c.judge!.channels);
      return {
        models: Object.fromEntries(c.siteModels.map((m) => [m.baseUrl, keys.siteKey(chatModelSlot(m.apiKeyEnv!))])),
        channels: Object.fromEntries(c.judge!.channels.map((ch, i) => [ch.url, keys.siteKey(channelSlots[i]!)])),
        uses: keys.uses().map((u) => [u.slot, u.purpose, u.ordinal]),
      };
    };
    const expected = {
      models: { "https://api.example.test/v1": typed.fast, "https://other.example.test/v1": typed.other },
      channels: { [a.url]: typed.a, [b.url]: typed.b },
    };
    const first = await called(before);
    const second = await called(after);
    expect({ models: first.models, channels: first.channels }).toEqual(expected);
    expect({ models: second.models, channels: second.channels }).toEqual(expected);
    // The ids are the same four; what moved is each one's `ordinal` (the page's 主 / 备用, 1 / 2).
    expect(first.uses).toEqual([
      ["chat_models:MODEL_KEY", "chat_models", 1],
      ["chat_models:OTHER_KEY", "chat_models", 2],
      [JA, "judge", 1],
      [JB, "judge", 2],
    ]);
    expect(second.uses).toEqual([
      ["chat_models:OTHER_KEY", "chat_models", 1],
      ["chat_models:MODEL_KEY", "chat_models", 2],
      [JB, "judge", 1],
      [JA, "judge", 2],
    ]);
    // A model added in front, or one dropped, moves no key either.
    const grown = config({ SITE_MODELS: JSON.stringify([{ ...model, id: "new", apiKeyEnv: "NEW_KEY", baseUrl: "https://new.example.test/v1" }, model, other]), JUDGE: JSON.stringify({ model: "jev-1", channels: [b] }) });
    const third = await called(grown);
    expect(third.models).toEqual({ "https://new.example.test/v1": null, ...expected.models });
    expect(third.channels).toEqual({ [b.url]: typed.b });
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
      expect(siteKey(bare, "chat_models:SITE_KEYS_TEST_BARE_KEY")).toBe(VARIABLE);
      expect(siteKey(bare, "chat_models:SITE_KEYS_TEST_UNSET_KEY")).toBeNull();
      expect(siteKey(bare, "chat_models:SITE_KEYS_TEST_OTHER_KEY")).toBeNull();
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
    const C = "chat_models:SHARED_KEY";
    const all = [C, JA, JB, "image"];
    expect(keys.uses().map((u) => u.slot)).toEqual(all);
    const now = () => all.map((slot) => [slot, keys.siteKey(slot), keys.siteKeyState(slot).source, keys.sharedWith(slot)]);

    expect(now()).toEqual([
      [C, VARIABLE, "variable", [JB, "image"]],
      [JA, "sk-variable-JUDGE-main-0001", "variable", []],
      [JB, VARIABLE, "variable", [C, "image"]],
      ["image", VARIABLE, "variable", [C, JB]],
    ]);

    // 画图 is given its own key.
    const written = row("image", STORED);
    keys.stored({ name: written.name, sealed: written.sealed, last4: written.last4, updatedAt: written.updated_at });
    t.state.rows = [written];
    await keys.settle();
    expect(now()).toEqual([
      [C, VARIABLE, "variable", [JB]],
      [JA, "sk-variable-JUDGE-main-0001", "variable", []],
      [JB, VARIABLE, "variable", [C]],
      ["image", STORED, "table", []],
    ]);

    // Cleared: back to the shared variable, and listed with the others again.
    keys.cleared("image");
    t.state.rows = [];
    await keys.settle();
    expect(now()[3]).toEqual(["image", VARIABLE, "variable", [C, JB]]);
    expect(now()[0]).toEqual([C, VARIABLE, "variable", [JB, "image"]]);
  });

  it("sharing is said only of uses whose key IS the variable's now: not of one whose stored key cannot be opened, nor where the variable is unset", async () => {
    const shared = config({
      SITE_MODELS: JSON.stringify([{ ...model, apiKeyEnv: "SHARED_KEY" }]),
      JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "SHARED_KEY" }] }),
    });
    const C = "chat_models:SHARED_KEY";
    const unset = createSiteKeys({ db: table([]).db, config: shared, env: {} });
    await unset.reload();
    expect([unset.siteKeyState(C).source, unset.sharedWith(C), unset.sharedWith(JA)]).toEqual(["none", [], []]);
    // (With the variable set and nothing stored, the two do share: what the next lines take away.)
    const sharing = createSiteKeys({ db: table([]).db, config: shared, env: { SHARED_KEY: VARIABLE } });
    await sharing.reload();
    expect([sharing.sharedWith(C), sharing.sharedWith(JA)]).toEqual([[JA], [C]]);
    const broken = createSiteKeys({ db: table([row(JA, STORED, { sealedFor: C })]).db, config: shared, env: { SHARED_KEY: VARIABLE } });
    await broken.reload();
    expect([broken.siteKeyState(JA).source, broken.sharedWith(JA), broken.sharedWith(C)]).toEqual(["unreadable", [], []]);
    expect(broken.sharedWith("image")).toEqual([]);
  });

  it("two judgement channels with different stored keys: each channel's lookup has its own", async () => {
    const two = config({ JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }, { url: "https://judge-b.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }] }) });
    const keys = createSiteKeys({ db: table([row(JA, "sk-stored-JUDGE-main-AAAA"), row(JB, "sk-stored-JUDGE-spare-BBBB")]).db, config: two, env: { JUDGE_KEY: VARIABLE } });
    await keys.reload();
    expect([keys.siteKey(JA), keys.siteKey(JB)]).toEqual(["sk-stored-JUDGE-main-AAAA", "sk-stored-JUDGE-spare-BBBB"]);
    expect([keys.siteKeyState(JA).last4, keys.siteKeyState(JB).last4]).toEqual(["AAAA", "BBBB"]);
    // One cleared: that channel alone is the variable again.
    keys.cleared(JB);
    expect([keys.siteKey(JA), keys.siteKey(JB)]).toEqual(["sk-stored-JUDGE-main-AAAA", VARIABLE]);
  });

  it("two judgement channels on ONE host are two slots still (`:2` for the later one), each with its own key", async () => {
    const same = config({ JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge.example.test/v1/systemone", apiKeyEnv: "JUDGE_KEY" }, { url: "https://judge.example.test/v2/systemone", apiKeyEnv: "JUDGE_KEY" }] }) });
    const keys = createSiteKeys({ db: table([row(`${J}:2`, STORED)]).db, config: same, env: { JUDGE_KEY: VARIABLE } });
    await keys.reload();
    expect(keys.uses().filter((u) => u.purpose === "judge").map((u) => [u.slot, u.ordinal])).toEqual([[J, 1], [`${J}:2`, 2]]);
    expect([keys.siteKey(J), keys.siteKey(`${J}:2`)]).toEqual([VARIABLE, STORED]);
  });

  it("a slot the configuration does not have answers nothing — whatever the table or a variable holds — and a service secret's variable is never read", async () => {
    // A configuration made past `loadConfig` (which refuses it at start) that names AUTH_SECRET as a second model's key.
    const loaded = config();
    const bent = { ...loaded, siteModels: [...loaded.siteModels, { ...loaded.siteModels[0]!, id: "bent", apiKeyEnv: "AUTH_SECRET" }] };
    const t = table([row("image", STORED), row("chat_models:OTHER_KEY", STORED), row("MODEL_KEY", STORED), row("chat_models:1", STORED), row(JB, STORED), row(`${J}:2`, STORED)]);
    const keys = createSiteKeys({ db: t.db, config: bent, env: { AUTH_SECRET: "the-service-secret", MODEL_KEY: VARIABLE, OTHER_KEY: VARIABLE, IMAGE_KEY: VARIABLE, DATABASE_URL: "postgres://x/y" } });
    await keys.reload();
    // Slots outside this configuration (no picture engine, one channel on one host, no model naming OTHER_KEY), and names that are no
    // slot at all — a variable's bare name, an id of revision 3's by position.
    for (const slot of ["image", "image_edit", "web_search", "chat_models:OTHER_KEY", JB, `${J}:2`, "MODEL_KEY", "chat_models:1", "judge:1", "AUTH_SECRET", "DATABASE_URL", ""]) {
      expect([slot, keys.siteKey(slot), keys.allowed(slot), keys.variableSet(slot), keys.sharedWith(slot)]).toEqual([slot, null, false, false, []]);
      expect(keys.siteKeyState(slot)).toEqual({ source: "none", last4: null, updatedAt: null });
    }
    expect(keys.allowed(M)).toBe(true);
    expect(keys.siteKey(M)).toBe(VARIABLE);
    // The slot whose variable is the service's own secret: that variable is not read, so it has no key.
    expect(keys.allowed("chat_models:AUTH_SECRET")).toBe(true);
    expect([keys.siteKey("chat_models:AUTH_SECRET"), keys.siteKeyState("chat_models:AUTH_SECRET").source, keys.variableSet("chat_models:AUTH_SECRET")]).toEqual([null, "none", false]);
  });

  it("the mail reads its own variable, RESEND_API_KEY, though it is one of the service's own secrets — and no other use may: a model naming it has no key", async () => {
    const loaded = config({ MAIL_MODE: "resend", MAIL_FROM: "Haiyo <no-reply@mail.example>" });
    // A configuration made past `loadConfig` (which refuses it at start) that names the mail's variable as a second model's key.
    const bent = { ...loaded, siteModels: [...loaded.siteModels, { ...loaded.siteModels[0]!, id: "bent", apiKeyEnv: MAIL_KEY_VARIABLE }] };
    const env = { RESEND_API_KEY: VARIABLE, MODEL_KEY: VARIABLE };
    const keys = createSiteKeys({ db: table([]).db, config: bent, env });
    await keys.reload();
    expect([keys.allowed("mail"), keys.siteKey("mail"), keys.variableSet("mail"), keys.siteKeyState("mail").source]).toEqual([true, VARIABLE, true, "variable"]);
    expect([keys.siteKey(`chat_models:${MAIL_KEY_VARIABLE}`), keys.siteKeyState(`chat_models:${MAIL_KEY_VARIABLE}`).source]).toEqual([null, "none"]);
    // Nor does it share its variable with that model on the page (the model's key is not that variable's).
    expect(keys.sharedWith("mail")).toEqual([]);
    expect(useVariableKey({ purpose: "mail", variable: MAIL_KEY_VARIABLE }, env)).toBe(VARIABLE);
    expect(useVariableKey({ purpose: "chat_models", variable: MAIL_KEY_VARIABLE }, env)).toBeNull();
    // The mail's exception is its own variable alone: no other secret is read for it.
    expect(useVariableKey({ purpose: "mail", variable: "AUTH_SECRET" }, { AUTH_SECRET: "the-service-secret" })).toBeNull();
    expect(useVariableKey({ purpose: "mail", variable: MAIL_KEY_VARIABLE }, { RESEND_API_KEY: "  " })).toBeNull();

    // A key stored for the mail comes before the variable; another use's row does not open as the mail's.
    const stored = createSiteKeys({ db: table([row("mail", STORED)]).db, config: bent, env });
    await stored.reload();
    expect([stored.siteKey("mail"), stored.siteKeyState("mail")]).toEqual([STORED, { source: "table", last4: "AbCd", updatedAt: "2026-12-09T08:00:00.000Z" }]);
    const moved = createSiteKeys({ db: table([row("mail", STORED, { sealedFor: "web_search" })]).db, config: bent, env });
    await moved.reload();
    expect([moved.siteKey("mail"), moved.siteKeyState("mail").source]).toEqual([null, "unreadable"]);
    // Without the mail delivered there is no such use, whatever the variable or the table holds.
    const outbox = createSiteKeys({ db: table([row("mail", STORED)]).db, config: config(), env });
    await outbox.reload();
    expect([outbox.allowed("mail"), outbox.siteKey("mail")]).toEqual([false, null]);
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
    const stored = await storeSiteKey(t, SECRET, { slot: JB, value: STORED, auditId: "7" });
    expect(stored).toMatchObject({ name: JB, last4: "AbCd", updatedAt: new Date("2026-12-10T08:00:00.000Z") });
    expect([seen[0]![0], seen[0]![2], seen[0]![3]]).toEqual([JB, "AbCd", "7"]);
    expect(openSiteKey(stored.sealed, SECRET, JB)).toBe(STORED);
    expect(() => openSiteKey(stored.sealed, SECRET, JA)).toThrow(KeyUnreadableError);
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

describe("push: the signing key and its id are ONE stored value (revision 5)", () => {
  /**
   * Whether `actual` is `expected`, asserted as a boolean under `what` (a label with nothing of a key): a value that may hold a `.p8` is
   * never what a failure prints.
   */
  const same = (actual: unknown, expected: unknown, what: string) => expect(isDeepStrictEqual(actual, expected), what).toBe(true);
  const pem = () => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const DEPLOYED_PEM = pem();
  const TYPED_PEM = pem();
  const APPLE = { APPLE_TEAM_ID: "ABCDE12345", APPLE_BUNDLE_ID: "org.haiyo.app" };
  const DEPLOYED = { APNS_KEY_ID: "KEY1234567", APNS_KEY_P8: DEPLOYED_PEM };
  const PUSH_USE = { slot: "push", purpose: "push", ordinal: 1, variable: "APNS_KEY_P8" } as const;

  it("a use there whenever the Team ID and bundle id are set — also with no deployment key, so a first pair can be entered —, last; none without both", () => {
    expect(isSiteKeySlot("push")).toBe(true);
    expect(siteKeyUses(config(APPLE)).at(-1)).toEqual(PUSH_USE);
    expect(siteKeyUses(config({ ...APPLE, ...DEPLOYED })).at(-1)).toEqual(PUSH_USE);
    expect(siteKeyUses(config({ ...APPLE, MAIL_MODE: "resend", MAIL_FROM: "Haiyo <no-reply@mail.example>" })).map((u) => u.slot)).toEqual([M, J, "mail", "push"]);
    const withoutBoth: Array<Record<string, string>> = [{}, { APPLE_TEAM_ID: "ABCDE12345" }, { APPLE_BUNDLE_ID: "org.haiyo.app" }, { ...APPLE, APPLE_TEAM_ID: "not-a-team" }, DEPLOYED];
    withoutBoth.forEach((without, i) => expect(siteKeyUses(config(without)).some((u) => u.slot === "push"), `case ${i} has a push use`).toBe(false));
  });

  it("the deployment's pair answers as ONE value — the pair start-up checked, never one variable alone; a stored pair comes before it", async () => {
    const withPair = config({ ...APPLE, ...DEPLOYED });
    same(pushPairOf(siteKey(withPair, "push")), { keyId: "KEY1234567", keyPem: DEPLOYED_PEM.trim() }, "the deployment's pair");
    same(pushPairOf(useVariableKey(PUSH_USE, {}, withPair.apple)), { keyId: "KEY1234567", keyPem: DEPLOYED_PEM.trim() }, "the deployment's pair, read as a use");
    // Half a pair, or a malformed half: nothing — whatever the variables say read apart.
    const halves: Array<Record<string, string>> = [{ APNS_KEY_P8: DEPLOYED_PEM }, { APNS_KEY_ID: "KEY1234567" }, { ...DEPLOYED, APNS_KEY_P8: "not-a-key" }, { ...DEPLOYED, APNS_KEY_ID: "key1234567" }];
    halves.forEach((half, i) => expect(siteKey(config({ ...APPLE, ...half }), "push") === null, `half ${i} answers nothing`).toBe(true));
    // No other use reads push's variable, nor push another's.
    expect(useVariableKey({ purpose: "chat_models", variable: "APNS_KEY_P8" }, { APNS_KEY_P8: DEPLOYED_PEM }) === null, "a chat model's use of push's variable").toBe(true);
    expect(useVariableKey({ purpose: "push", variable: "MODEL_KEY" }, { MODEL_KEY: VARIABLE }, withPair.apple)).toBeNull();

    const fromVariable = createSiteKeys({ db: table([]).db, config: withPair, env: {} });
    await fromVariable.reload();
    expect([fromVariable.siteKeyState("push"), fromVariable.variableSet("push"), fromVariable.sharedWith("push")]).toEqual([{ source: "variable", last4: null, updatedAt: null }, true, []]);

    const value = pushPairValue({ keyId: "NEWKEY0001", keyPem: TYPED_PEM.trim() });
    for (const c of [withPair, config(APPLE)]) {
      const stored = createSiteKeys({ db: table([{ ...row("push", value), last4: "0001" }]).db, config: c, env: {} });
      await stored.reload();
      same(pushPairOf(stored.siteKey("push")), { keyId: "NEWKEY0001", keyPem: TYPED_PEM.trim() }, "the stored pair");
      expect(stored.siteKeyState("push")).toEqual({ source: "table", last4: "0001", updatedAt: "2026-12-09T08:00:00.000Z" });
    }
    const none = createSiteKeys({ db: table([]).db, config: config(APPLE), env: {} });
    await none.reload();
    expect([none.allowed("push"), none.siteKey("push") === null, none.siteKeyState("push").source, none.variableSet("push")]).toEqual([true, true, "none", false]);
  });

  it("a pair typed in the back office is checked as start-up checks the variables, and the one that is wrong is named", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    same(checkPushPair("NEWKEY0001", TYPED_PEM), { pair: { keyId: "NEWKEY0001", keyPem: TYPED_PEM.trim() } }, "the pair as typed");
    // Pasted on one line with `\n`, or with CRLF, or with the white space around the id: the same pair as kept.
    same(checkPushPair(" NEWKEY0001 ", TYPED_PEM.trim().replace(/\n/g, "\\n")), { pair: { keyId: "NEWKEY0001", keyPem: TYPED_PEM.trim() } }, "pasted on one line");
    same(checkPushPair("NEWKEY0001", TYPED_PEM.replace(/\n/g, "\r\n")), { pair: { keyId: "NEWKEY0001", keyPem: TYPED_PEM.trim() } }, "pasted with CRLF");
    for (const id of ["newkey0001", "NEWKEY001", "NEWKEY00012", ""]) same(checkPushPair(id, TYPED_PEM), { wrong: "key_id" }, `the id "${id}"`);
    ["not-a-key", rsa, TYPED_PEM.replace("PRIVATE KEY", "PUBLIC KEY"), ""].forEach((p8, i) => same(checkPushPair("NEWKEY0001", p8), { wrong: "p8" }, `wrong key ${i}`));
    expect(checkPushPair("bad", "bad")).toEqual({ wrong: "both" });
    // What is kept: the two together, in one JSON object, read back as they went in.
    const value = pushPairValue({ keyId: "NEWKEY0001", keyPem: TYPED_PEM.trim() });
    same(JSON.parse(value), { keyId: "NEWKEY0001", p8: TYPED_PEM.trim() }, "the stored value");
    same(pushPairOf(value), { keyId: "NEWKEY0001", keyPem: TYPED_PEM.trim() }, "the stored value read back");
    ["", "{}", "[]", "null", "sk-not-json-0000", JSON.stringify({ keyId: "NEWKEY0001" }), JSON.stringify({ p8: TYPED_PEM }), JSON.stringify({ keyId: "bad", p8: TYPED_PEM })].forEach((broken, i) =>
      expect(pushPairOf(broken) === null, `broken value ${i} reads as no pair`).toBe(true),
    );
  });

  it("stored with the key id's last four (what Apple's console shows), never anything of the key", async () => {
    const seen: unknown[][] = [];
    const t = {
      query: async (_text: string, params: unknown[]) => {
        seen.push(params);
        return { rows: [{ updated_at: new Date("2026-12-10T08:00:00.000Z") }], rowCount: 1 };
      },
    } as unknown as Queryable;
    const value = pushPairValue({ keyId: "NEWKEY0001", keyPem: TYPED_PEM.trim() });
    const stored = await storeSiteKey(t, SECRET, { slot: "push", value, last4: "0001", auditId: "9" });
    expect([stored.last4, seen[0]![2]]).toEqual(["0001", "0001"]);
    expect(openSiteKey(stored.sealed, SECRET, "push") === value, "the sealed value opens as it went in").toBe(true);
    expect(() => openSiteKey(stored.sealed, SECRET, "mail")).toThrow(KeyUnreadableError);
  });
});
