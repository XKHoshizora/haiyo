import { describe, expect, it } from "vitest";
import type { Protocol } from "../src/config.ts";
import { AppError } from "../src/errors.ts";
import { ratioKey } from "../src/metering/tokens.ts";
import type { ListedEntry } from "../src/providers/interfaces.ts";
import {
  applyListing,
  createProvider,
  destinationChanges,
  loadProviderForCall,
  lockProviderModels,
  markRouteResult,
  markToolsOff,
  markToolsOn,
  mergeListedModels,
  providerInterfaces,
  readListing,
  repliedOn,
  storeListing,
  toolsOf,
  updateProvider,
  type ListingSnapshot,
  type NewProvider,
  type ProviderModel,
  type ProviderPatch,
} from "../src/providers/store.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { isRunEnd } from "../src/agents/runtime/port.ts";
import { modelRoute } from "../src/providers/interfaces.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { providerBody } from "./helpers/providers.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import type { Queryable } from "../src/db.ts";
import { resolveModel } from "../src/models/resolve.ts";
import { KeyUnreadableError } from "../src/providers/crypto.ts";

/**
 * The provider store with several interfaces (docs/design/2026-12-04-provider-endpoints.md §2, §5, §6, §8): the main address,
 * the interfaces and their overrides, the origins the key was entered for (`key_required`), the listing snapshot and its
 * revision (`listing_stale`), `sources` applied from it, what is learned per interface, and the destination changes an edit
 * would make (`route_change`).
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const secret = () => app.deps.config.providerKeySecret;
const model = (name: string, over: Partial<ProviderModel> = {}): ProviderModel => ({ name, vision: false, pdf: false, reasoning: false, contextTokens: 16000, ...over });

const create = (owner: Actor, input: Partial<NewProvider> & Record<string, unknown>) =>
  db.tx((t) => createProvider(t, owner.id, { name: "relay", apiKey: "sk-test-key-0000ABCD", models: [], ...input } as NewProvider, secret()));
const update = (owner: Actor, id: string, patch: ProviderPatch) => db.tx((t) => updateProvider(t, owner.id, id, patch, secret()));
/** The AppError a promise fails with, as `{ status, code, details }`. */
async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    if (err instanceof AppError) return { status: err.status, code: err.code, details: err.details };
    throw err;
  }
  throw new Error("it did not fail");
}
const stored = async (id: string) =>
  (
    await db.query<{ base_url: string; base_as_typed: boolean; key_origins: string[]; key_last4: string; models: unknown; listing_rev: number }>(
      "select base_url, base_as_typed, key_origins, key_last4, models, listing_rev from providers where id = $1",
      [id],
    )
  ).rows[0]!;
const endpointsOf = async (id: string) =>
  (await db.query<{ protocol: string; base_url: string | null }>("select protocol, base_url from provider_endpoints where provider_id = $1 order by protocol", [id])).rows;

describe("creating: the main address, the interfaces, the key's origins", () => {
  it("with interfaces and an override: one row each, the key's origins are the main one and every effective one; the row reads them back", async () => {
    const owner = await signUp(app, "pe_make");
    const made = await create(owner, {
      main: { url: "https://relay.example.com", asTyped: false },
      interfaces: ["anthropic", "openai_chat"],
      overrides: [{ protocol: "anthropic", baseUrl: "https://claude.example.net/v1" }],
      models: [model("gpt-6"), { ...model("pinned"), interface: "anthropic" } as ProviderModel],
    });
    expect(await endpointsOf(made.id)).toEqual([
      { protocol: "anthropic", base_url: "https://claude.example.net/v1" },
      { protocol: "openai_chat", base_url: null },
    ]);
    expect(await stored(made.id)).toMatchObject({ base_url: "https://relay.example.com", base_as_typed: false, key_origins: ["https://relay.example.com", "https://claude.example.net"] });
    expect(made.endpoints).toEqual([
      { protocol: "openai_chat", override: null, baseUrl: "https://relay.example.com/v1" },
      { protocol: "anthropic", override: "https://claude.example.net/v1", baseUrl: "https://claude.example.net/v1" },
    ]);
    expect([made.mainUrl, made.baseAsTyped, made.listingRev]).toEqual(["https://relay.example.com", false, 0]);
    // A model given an interface is the owner's choice.
    expect(made.models.map((m) => [m.name, m.interface, m.interfaceBy])).toEqual([
      ["gpt-6", undefined, undefined],
      ["pinned", "anthropic", "owner"],
    ]);
  });

  it("the shorthand (one protocol and its stored URL) is the migration's rule: the same protocol and URL are called as before", async () => {
    const owner = await signUp(app, "pe_short");
    for (const [i, [protocol, baseUrl]] of ([
      ["openai_chat", "https://api.example.com/v1"],
      ["gemini", "https://api.example.com/v1beta"],
      ["openai_chat", "https://open.bigmodel.example.cn/api/paas/v4"],
      ["anthropic", "https://api.example.com/custom"],
    ] as Array<[Protocol, string]>).entries()) {
      const made = await create(owner, { name: `p${i}`, protocol, baseUrl });
      expect([made.protocol, made.baseUrl, made.endpoints.length]).toEqual([protocol, baseUrl, 1]);
      const call = (await loadProviderForCall(db, owner.id, made.id, secret()))!;
      expect([call.protocol, call.baseUrl, call.apiKey, call.keyOrigins]).toEqual([protocol, baseUrl, "sk-test-key-0000ABCD", [new URL(baseUrl).origin]]);
      expect((await lockProviderModels(db, owner.id, made.id))!.protocol).toBe(protocol);
    }
  });

  it("an empty set of interfaces, or an override outside it, is 400 invalid_request and nothing is made", async () => {
    const owner = await signUp(app, "pe_bad");
    const main = { url: "https://relay.example.com", asTyped: false };
    expect(await refusal(create(owner, { main, interfaces: [] }))).toMatchObject({ status: 400, code: "invalid_request" });
    expect(await refusal(create(owner, { main, interfaces: ["openai_chat"], overrides: [{ protocol: "gemini", baseUrl: "https://g.example.com/v1beta" }] }))).toMatchObject({
      status: 400,
      code: "invalid_request",
    });
    expect((await db.query("select 1 from providers where owner_id = $1", [owner.id])).rowCount).toBe(0);
  });
});

describe("editing: key_required, interfaces and overrides", () => {
  const main = { url: "https://relay.example.com", asTyped: false };

  it("key_required for a new main origin even when every interface is overridden; with the key, its origins are the new ones", async () => {
    const owner = await signUp(app, "pe_key");
    const made = await create(owner, { main, interfaces: ["openai_chat"], overrides: [{ protocol: "openai_chat", baseUrl: "https://relay.example.com/v1" }] });
    const moved = { main: { url: "https://elsewhere.example.org", asTyped: false } };
    expect(await refusal(update(owner, made.id, moved))).toMatchObject({ status: 400, code: "key_required" });
    expect(await stored(made.id)).toMatchObject({ base_url: "https://relay.example.com", key_origins: ["https://relay.example.com"] });
    // An override moved to another origin needs it too; a path on the same origin does not.
    expect(await refusal(update(owner, made.id, { overrides: [{ protocol: "openai_chat", baseUrl: "https://other.example.net/v1" }] }))).toMatchObject({ code: "key_required" });
    const samePath = await update(owner, made.id, { overrides: [{ protocol: "openai_chat", baseUrl: "https://relay.example.com/openai/v1" }] });
    expect(samePath.endpoints[0]!.baseUrl).toBe("https://relay.example.com/openai/v1");

    const rekeyed = await update(owner, made.id, { ...moved, apiKey: "sk-another-key-0000WXYZ" });
    expect([rekeyed.mainUrl, rekeyed.keyLast4, rekeyed.keyOrigins]).toEqual(["https://elsewhere.example.org", "WXYZ", ["https://elsewhere.example.org", "https://relay.example.com"]]);
    // Ticking an interface derived from the main address needs no key: its origin is one the key was entered for.
    const ticked = await update(owner, made.id, { interfaces: ["openai_chat", "gemini"] });
    expect(ticked.endpoints.map((e) => [e.protocol, e.baseUrl])).toEqual([
      ["openai_chat", "https://relay.example.com/openai/v1"],
      ["gemini", "https://elsewhere.example.org/v1beta"],
    ]);
  });

  it("filling an override ticks its row; clearing it follows the main address; an empty set or an override outside a given set is 400", async () => {
    const owner = await signUp(app, "pe_ticks");
    const made = await create(owner, { main, interfaces: ["openai_chat"] });
    const filled = await update(owner, made.id, { overrides: [{ protocol: "anthropic", baseUrl: "https://relay.example.com/claude/v1" }] });
    expect(await endpointsOf(made.id)).toEqual([
      { protocol: "anthropic", base_url: "https://relay.example.com/claude/v1" },
      { protocol: "openai_chat", base_url: null },
    ]);
    expect(filled.endpoints.map((e) => e.protocol)).toEqual(["openai_chat", "anthropic"]);
    const cleared = await update(owner, made.id, { overrides: [{ protocol: "anthropic", baseUrl: null }] });
    expect(cleared.endpoints.map((e) => [e.protocol, e.override, e.baseUrl])).toEqual([
      ["openai_chat", null, "https://relay.example.com/v1"],
      ["anthropic", null, "https://relay.example.com/v1"],
    ]);
    expect(await refusal(update(owner, made.id, { interfaces: [] }))).toMatchObject({ status: 400, code: "invalid_request" });
    expect(await refusal(update(owner, made.id, { interfaces: ["openai_chat"], overrides: [{ protocol: "gemini", baseUrl: "https://relay.example.com/v1beta" }] }))).toMatchObject({
      status: 400,
      code: "invalid_request",
    });
    expect((await endpointsOf(made.id)).map((e) => e.protocol)).toEqual(["anthropic", "openai_chat"]);
  });

  it("models: a given interface is the owner's, null is 自动; what the server keeps (sources, learned, the migration's pin) is never taken from the client", async () => {
    const owner = await signUp(app, "pe_models");
    const made = await create(owner, { main, interfaces: ["openai_chat", "anthropic"] });
    await db.query("update providers set models = $2::jsonb where id = $1", [
      made.id,
      JSON.stringify([
        { ...model("a"), interface: "anthropic", interfaceBy: "migration", learned: { anthropic: { tools: false } }, sources: [{ address: "https://relay.example.com/v1", kind: "list" }] },
        { ...model("b"), tools: true },
      ]),
    ]);
    const edited = await update(owner, made.id, {
      models: [
        { ...model("a", { vision: true }), sources: [{ address: "https://evil.example/v1", kind: "list", declared: ["gemini"] }], learned: { openai_chat: { tools: true } } } as never,
        { ...model("b"), interface: "openai_chat" },
        { ...model("c"), interface: null },
      ],
    });
    expect(edited.models).toEqual([
      { ...model("a", { vision: true }), interface: "anthropic", interfaceBy: "migration", learned: { anthropic: { tools: false } }, sources: [{ address: "https://relay.example.com/v1", kind: "list" }] },
      { ...model("b"), tools: true, interface: "openai_chat", interfaceBy: "owner" },
      model("c"),
    ]);
    const auto = await update(owner, made.id, { models: [{ ...model("a"), interface: null }, model("b"), model("c")] });
    expect(auto.models.map((m) => [m.name, m.interface, m.interfaceBy, m.tools])).toEqual([
      ["a", undefined, undefined, undefined],
      ["b", "openai_chat", "owner", true],
      ["c", undefined, undefined, undefined],
    ]);
  });
});

describe("the listing snapshot and applying a sync", () => {
  const main = { url: "https://relay.example.com", asTyped: false };
  const CHAT = "https://relay.example.com/v1";
  const CLAUDE = "https://claude.example.net/v1";

  it("a list already stored cannot be applied after a key save, and a fresh list never reuses that revision", async () => {
    const owner = await signUp(app, "listedagain");
    const made = await create(owner, { main, interfaces: ["openai_chat"] });
    const snapshot: ListingSnapshot = { entries: [], reads: [{ protocols: ["openai_chat"], address: CHAT, listed: true }] };
    const read = () => db.tx((t) => storeListing(t, owner.id, made.id, snapshot));
    const rev = await read();
    // A change of key cannot also spend a listing made with its predecessor. The whole edit fails, so the
    // old revision still works on its own, until a separate key save retires it.
    const before = await stored(made.id);
    expect(await refusal(update(owner, made.id, { apiKey: "k".repeat(24), listingRev: rev }))).toMatchObject({ status: 409, code: "listing_stale" });
    expect(JSON.stringify(await stored(made.id)) === JSON.stringify(before)).toBe(true);
    expect((await update(owner, made.id, { listingRev: rev })).listingRev).toBe(rev);
    await update(owner, made.id, { apiKey: "a".repeat(24) });
    expect((await readListing(db, owner.id, made.id))?.snapshot).toBeNull();
    expect(await refusal(update(owner, made.id, { listingRev: rev }))).toMatchObject({ status: 409, code: "listing_stale" });
    const next = await read();
    expect(next).toBeGreaterThan(rev);
    expect((await update(owner, made.id, { listingRev: next })).listingRev).toBe(next);
  });

  it("each snapshot is a new revision; a stale listingRev is 409 listing_stale and nothing is written", async () => {
    const owner = await signUp(app, "pe_stale");
    const made = await create(owner, { main, interfaces: ["openai_chat"], models: [model("old")] });
    const snapshot: ListingSnapshot = { entries: [{ name: "new", sources: [{ address: CHAT, kind: "list", declared: ["openai_chat"] }] }], reads: [{ protocols: ["openai_chat"], address: CHAT, listed: true }] };
    const first = await db.tx((t) => storeListing(t, owner.id, made.id, snapshot));
    const second = await db.tx((t) => storeListing(t, owner.id, made.id, snapshot));
    expect([first, second]).toEqual([1, 2]);
    expect(await readListing(db, owner.id, made.id)).toEqual({ rev: 2, snapshot });
    const before = await stored(made.id);
    expect(await refusal(update(owner, made.id, { models: [model("old"), model("new")], listingRev: 1 }))).toMatchObject({ status: 409, code: "listing_stale" });
    expect(await stored(made.id)).toEqual(before);
    const applied = await update(owner, made.id, { models: [model("old"), model("new")], listingRev: 2 });
    expect(applied.models.map((m) => [m.name, m.sources])).toEqual([
      ["old", undefined],
      ["new", [{ address: CHAT, kind: "list", declared: ["openai_chat"] }]],
    ]);
    // Not the owner's: 404, and nothing stored.
    const stranger = await signUp(app, "pe_stranger");
    expect(await refusal(db.tx((t) => storeListing(t, stranger.id, made.id, snapshot)))).toMatchObject({ status: 404 });
  });

  it("sources from an address that gave no list this time are kept; those from one that did are replaced; only names in the snapshot are touched", () => {
    const models: ProviderModel[] = [
      { ...model("both"), sources: [{ address: CHAT, kind: "list", declared: ["openai_chat"] }, { address: CLAUDE, kind: "list", declared: ["anthropic"] }] },
      { ...model("gone-here"), sources: [{ address: CHAT, kind: "list" }, { address: "https://relay.example.com/api/models", kind: "sibling", ownedBy: "openai" }] },
      { ...model("untouched"), sources: [{ address: CHAT, kind: "list" }] },
      model("fresh"),
    ];
    const entries: ListedEntry[] = [
      { name: "both", sources: [{ address: CHAT, kind: "list", declared: ["openai_chat", "openai_responses"] }] },
      { name: "gone-here", sources: [{ address: CHAT, kind: "list", ownedBy: "openai" }] },
      { name: "fresh", sources: [{ address: CHAT, kind: "list" }] },
    ];
    const snapshot: ListingSnapshot = {
      entries,
      reads: [
        { protocols: ["openai_chat", "openai_responses"], address: CHAT, listed: true },
        { protocols: ["anthropic"], address: CLAUDE, listed: false },
      ],
    };
    expect(applyListing(models, snapshot).map((m) => [m.name, m.sources])).toEqual([
      ["both", [{ address: CHAT, kind: "list", declared: ["openai_chat", "openai_responses"] }, { address: CLAUDE, kind: "list", declared: ["anthropic"] }]],
      ["gone-here", [{ address: CHAT, kind: "list", ownedBy: "openai" }]],
      ["untouched", [{ address: CHAT, kind: "list" }]],
      ["fresh", [{ address: CHAT, kind: "list" }]],
    ]);
  });

  it("/models/refresh's merge: every name added, the snapshot stored and applied in the same transaction", async () => {
    const owner = await signUp(app, "pe_refresh");
    const made = await create(owner, { main, interfaces: ["openai_chat"], models: [model("kept", { tools: false })] });
    const snapshot: ListingSnapshot = {
      entries: [
        { name: "kept", sources: [{ address: CHAT, kind: "list" }] },
        { name: "added", sources: [{ address: CHAT, kind: "list", declared: ["openai_chat"] }] },
      ],
      reads: [{ protocols: ["openai_chat"], address: CHAT, listed: true }],
    };
    const merged = await db.tx((t) => mergeListedModels(t, owner.id, made.id, ["kept", "added"], { listing: snapshot }));
    expect(merged.models).toEqual([
      { ...model("kept", { tools: false }), sources: [{ address: CHAT, kind: "list" }] },
      { name: "added", sources: [{ address: CHAT, kind: "list", declared: ["openai_chat"] }] },
    ]);
    expect(merged.listingRev).toBe(1);
    // Without a listing it adds names as it always did.
    const plain = await db.tx((t) => mergeListedModels(t, owner.id, made.id, ["third"]));
    expect(plain.models.map((m) => m.name)).toEqual(["kept", "added", "third"]);
  });
});

describe("what is learned is per interface", () => {
  it("markTools* write learned[protocol]; the owner's own word wins", async () => {
    const owner = await signUp(app, "pe_learn");
    const made = await create(owner, {
      main: { url: "https://relay.example.com", asTyped: false },
      interfaces: ["openai_chat", "anthropic"],
      models: [model("gpt-6"), model("claude-sonnet-5-5"), model("said", { tools: true })],
    });
    // (Learned on Anthropic, which gpt-6 does not go through now — Chat is its family's —: nobody is told; night of 12-08, T1 B5.)
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "gpt-6", "anthropic"))).toBe(false);
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "gpt-6", "anthropic"))).toBe(false);
    expect(await db.tx((t) => markToolsOn(t, owner.id, made.id, "gpt-6", "openai_chat"))).toBe(true);
    expect(await db.tx((t) => markToolsOn(t, owner.id, made.id, "gpt-6", "openai_chat"))).toBe(false);
    // The owner said: nothing to learn on top of it.
    expect(await db.tx((t) => markToolsOn(t, owner.id, made.id, "said", "openai_chat"))).toBe(false);
    // Always the interface given (the one the reply was called through), never worked out again here (fix round 1, B4).
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "claude-sonnet-5-5", "anthropic"))).toBe(true);
    const models = (await loadProviderForCall(db, owner.id, made.id, secret()))!.models;
    expect(models.map((m) => [m.name, m.tools, m.learned])).toEqual([
      ["gpt-6", undefined, { anthropic: { tools: false }, openai_chat: { tools: true } }],
      ["claude-sonnet-5-5", undefined, { anthropic: { tools: false } }],
      ["said", true, undefined],
    ]);
    const [gpt, claude, said] = models;
    expect([toolsOf(gpt!, "openai_chat"), toolsOf(gpt!, "anthropic"), toolsOf(gpt!, "gemini")]).toEqual([true, false, undefined]);
    expect(toolsOf(claude!, "openai_chat")).toBeUndefined();
    expect(toolsOf({ ...said!, learned: { openai_chat: { tools: false } } }, "openai_chat")).toBe(true);
  });

  it("ratioKey carries the interface: given, or the call's protocol", () => {
    const resolved = { source: "provider", name: "gpt-6", providerId: "row-1", call: { protocol: "openai_chat" } } as const;
    expect(ratioKey(resolved)).toBe("provider:row-1:openai_chat:gpt-6");
    expect(ratioKey({ ...resolved, via: "anthropic" })).toBe("provider:row-1:anthropic:gpt-6");
    expect(ratioKey({ source: "site", name: "fast" })).toBe("site:fast");
    expect(() => ratioKey({ source: "provider", name: "gpt-6", providerId: "row-1" })).toThrow();
  });
});

describe("keeping a route", () => {
  /** Chat would win for a new model here. Only the order in which the owner enabled the interfaces keeps this one on Messages. */
  async function keptMessages(owner: Actor) {
    const baseUrl = "https://relay.example.com/v1";
    const name = "deepseek-chat";
    const { id } = await create(owner, { protocol: "anthropic", baseUrl, models: [model(name)] });
    await update(owner, id, { interfaces: ["anthropic", "openai_chat", "openai_responses"] });
    const { keyStamp, apiKey } = (await loadProviderForCall(db, owner.id, id, secret()))!;
    const record = (protocol: Protocol, result: "reply" | "refused") =>
      db.tx((t) => markRouteResult(t, owner.id, { providerId: id, name, protocol, baseUrl, keyStamp }, result));
    return { id, name, apiKey, record };
  }

  it("replacing the key forgets what answered and keeps a live Agent on Messages without asking to move", async () => {
    const owner = await signUp(app, "pe_keep_key");
    const { id, name, apiKey, record } = await keptMessages(owner);
    await mustCreateAgent(app, owner, { model: { source: "provider", providerId: id, model: name } });
    expect(await record("anthropic", "reply")).toBe(true);
    const next = await update(owner, id, { apiKey: apiKey + "2", confirm: false });
    expect(modelRoute(next.models[0]!, providerInterfaces(next))).toEqual({ via: "anthropic", basis: "kept" });
    expect(repliedOn(next.models[0]!)).toEqual([]);
  });

  it("changing the Messages path asks about that path and keeps Messages, while removing it asks about the ordinary first choice", async () => {
    const owner = await signUp(app, "pe_keep_path");
    const { id, name, record } = await keptMessages(owner);
    await mustCreateAgent(app, owner, { model: { source: "provider", providerId: id, model: name } });
    expect(await record("anthropic", "reply")).toBe(true);
    const path = { overrides: [{ protocol: "anthropic", baseUrl: "https://relay.example.com/other/v1" }] } as const;
    const moved = { protocol: "anthropic", url: "https://relay.example.com/other/v1/messages", state: "unverified" };
    expect(await refusal(update(owner, id, { ...path, confirm: false }))).toMatchObject({
      code: "route_change", details: { changes: [{ from: { protocol: "anthropic", state: "recent" }, to: moved }] },
    });
    const next = await update(owner, id, { ...path, confirm: true });
    expect(modelRoute(next.models[0]!, providerInterfaces(next))).toEqual({ via: "anthropic", basis: "kept" });
    expect(repliedOn(next.models[0]!)).toEqual([]);

    const remove = { interfaces: ["openai_responses", "openai_chat"] } as const;
    expect(await refusal(update(owner, id, { ...remove, confirm: false }))).toMatchObject({
      code: "route_change", details: { changes: [{ from: moved, to: { protocol: "openai_chat", state: "unverified" } }] },
    });
    const removed = await update(owner, id, { ...remove, confirm: true });
    expect(modelRoute(removed.models[0]!, providerInterfaces(removed))).toEqual(modelRoute(model(name), providerInterfaces(removed)));
  });

  it("a reply from years ago still supports a repair until the same interface refuses the model", async () => {
    const owner = await signUp(app, "pe_old_reply");
    const { id, record } = await keptMessages(owner);
    expect(await record("openai_chat", "reply")).toBe(true);
    await db.query(`update providers set models = jsonb_set(models, '{0,learned,openai_chat,reply,at}', '"2020-01-01T00:00:00.000Z"') where id = $1`, [id]);
    expect(await record("anthropic", "refused")).toBe(true);
    const repaired = await update(owner, id, { confirm: false });
    expect(repliedOn(repaired.models[0]!)).toEqual(["openai_chat"]);
    expect(modelRoute(repaired.models[0]!, providerInterfaces(repaired)).via).toBe("openai_chat");
    expect(await record("openai_chat", "refused")).toBe(true);
    const read = (await loadProviderForCall(db, owner.id, id, secret()))!;
    expect(repliedOn(read.models[0]!)).toEqual([]);
  });

  it("enabling Chat and Responses leaves both migrated and automatic DeepSeek models on Messages, including a live Agent", async () => {
    const owner = await signUp(app, "pe_keep");
    const baseUrl = "https://api.deepseek.com/anthropic/v1";
    const made = await create(owner, { protocol: "anthropic", baseUrl, models: [model("deepseek-chat"), model("deepseek-reasoner")] });
    await db.query(`update providers set models = jsonb_set(models, '{0}', (models->0) || '{"interface":"anthropic","interfaceBy":"migration"}') where id = $1`, [made.id]);
    await mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.id, model: "deepseek-chat" } });
    const enabled = await update(owner, made.id, { interfaces: ["anthropic", "openai_chat", "openai_responses"], confirm: false });
    expect(enabled.models.map((m) => m.interfaceBy)).toEqual(["kept", "kept"]);
    const read = await loadProviderForCall(db, owner.id, made.id, secret());
    for (const m of read!.models) expect(modelRoute(m, read!.interfaces)).toEqual({ via: "anthropic", basis: "kept" });
    expect(enabled.endpoints.find((e) => e.protocol === "anthropic")?.baseUrl).toBe(baseUrl);
    const next = await update(owner, made.id, { interfaces: ["anthropic", "openai_chat"], models: [...made.models.map((m) => model(m.name)), model("new-model")], confirm: false });
    expect(next.models[0]?.interface).toBe("anthropic");
    expect(next.models[2]?.interface).toBeUndefined();
    const removed = await update(owner, made.id, { interfaces: ["openai_chat"], confirm: true });
    expect(removed.models[0]?.interface).toBeUndefined();
    const restored = await update(owner, made.id, { interfaces: ["openai_chat", "anthropic"], confirm: false });
    expect(restored.models[0]?.interface).toBeUndefined();
  });

  it("a late reply cannot vouch for a new address or key, or erase learned tools", async () => {
    const owner = await signUp(app, "pe_late");
    const made = await create(owner, { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", models: [model("one")] });
    const before = (await loadProviderForCall(db, owner.id, made.id, secret()))!;
    const record = () => db.tx((t) => markRouteResult(t, owner.id, { providerId: made.id, name: "one", protocol: "anthropic", baseUrl: before.baseUrl, keyStamp: before.keyStamp }, "reply"));
    await db.tx((t) => markToolsOff(t, owner.id, made.id, "one", "anthropic"));
    expect(await record()).toBe(true);
    expect((await update(owner, made.id, { name: "new" })).models[0]?.learned?.anthropic?.tools).toBe(false);
    const moved = await update(owner, made.id, { main: { url: "https://relay.example.com/other", asTyped: false } });
    expect(moved.models[0]?.learned).toEqual({ anthropic: { tools: false } });
    expect(await record()).toBe(false);
    await update(owner, made.id, { apiKey: before.apiKey, main: { url: "https://relay.example.com", asTyped: false } });
    expect(await record()).toBe(false);
  });

  it("enabling an interface an old choice named while it was off keeps the route in use", async () => {
    const owner = await signUp(app, "pe_oldchoice");
    const made = await create(owner, { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", models: [model("gpt-6", { interface: "openai_chat" })] });
    const next = await update(owner, made.id, { interfaces: ["anthropic", "openai_chat"] });
    expect(next.models[0]).toMatchObject({ interface: "anthropic", interfaceBy: "kept" });
    const chosen = await update(owner, made.id, { models: [model("gpt-6", { interface: "openai_chat" })] });
    expect(chosen.models[0]).toMatchObject({ interface: "openai_chat", interfaceBy: "owner" });
  });

  it("a migration pin which had already expired does not take a model back from Chat", async () => {
    const owner = await signUp(app, "pe_old");
    const made = await create(owner, { main: { url: "https://relay.example.com", asTyped: false }, interfaces: ["anthropic", "openai_chat"], models: [model("gpt-6")] });
    await db.query(`update providers set models = jsonb_set(models, '{0}', (models->0) || '{"interface":"anthropic","interfaceBy":"migration"}') where id = $1`, [made.id]);
    const after = await update(owner, made.id, { interfaces: ["anthropic", "openai_chat", "openai_responses"] });
    expect(modelRoute(after.models[0]!, { baseUrl: after.mainUrl, baseAsTyped: false, endpoints: after.endpoints }).via).toBe("openai_chat");
  });
});

describe("destination changes (route_change)", () => {
  it("a change of request URL is grouped by model, and availability changes still reach the Agents", () => {
    const one = { baseUrl: "https://relay.example.com", baseAsTyped: false, endpoints: [{ protocol: "anthropic" as const, baseUrl: null }] };
    const two = { ...one, endpoints: [{ protocol: "openai_chat" as const, baseUrl: null }, ...one.endpoints] };
    const pinned = { ...model("gpt-6"), interface: "anthropic" as const, interfaceBy: "migration" as const };
    const agents = [
      { id: "a1", name: "甲", model: "gpt-6" },
      { id: "a2", name: "乙", model: "gpt-6" },
      { id: "a3", name: "丙", model: "claude-sonnet-5-5" },
    ];
    const models = [pinned, model("claude-sonnet-5-5")];
    expect(destinationChanges({ interfaces: one, models }, { interfaces: two, models }, agents)).toEqual([
      {
        model: "gpt-6",
        agents: [
          { id: "a1", name: "甲" },
          { id: "a2", name: "乙" },
        ],
        from: { protocol: "anthropic", url: "https://relay.example.com/v1/messages", state: "unverified" },
        to: { protocol: "openai_chat", url: "https://relay.example.com/v1/chat/completions", state: "unverified" },
      },
    ]);
    // A new origin for the interface it goes through.
    const moved = { ...one, endpoints: [{ protocol: "anthropic" as const, baseUrl: "https://claude.example.net/v1" }] };
    expect(destinationChanges({ interfaces: one, models }, { interfaces: moved, models }, agents).map((c) => [c.model, c.to])).toEqual([
      ["gpt-6", { protocol: "anthropic", url: "https://claude.example.net/v1/messages", state: "unverified" }],
      ["claude-sonnet-5-5", { protocol: "anthropic", url: "https://claude.example.net/v1/messages", state: "unverified" }],
    ]);
    // Usable → unavailable: it declares only Gemini now.
    const declared = [pinned, { ...model("claude-sonnet-5-5"), sources: [{ address: "https://relay.example.com/v1", kind: "list" as const, declared: ["gemini" as const] }] }];
    expect(destinationChanges({ interfaces: one, models }, { interfaces: one, models: declared }, agents).map((c) => [c.model, c.from, c.to])).toEqual([
      ["claude-sonnet-5-5", { protocol: "anthropic", url: "https://relay.example.com/v1/messages", state: "unverified" }, null],
    ]);
    // A path on the same origin, a model no Agent uses: no change to ask about.
    const path = { ...one, endpoints: [{ protocol: "anthropic" as const, baseUrl: "https://relay.example.com/v2" }] };
    expect(destinationChanges({ interfaces: one, models }, { interfaces: path, models }, agents).map((c) => c.to?.url)).toEqual([
      "https://relay.example.com/v2/messages",
      "https://relay.example.com/v2/messages",
    ]);
    expect(destinationChanges({ interfaces: one, models }, { interfaces: one, models }, [{ id: "a4", name: "丁", model: "nobody-has-it" }])).toEqual([]);
    // Fix round 1: a model taken off the list is usable → unavailable, one put back unavailable → usable (a missing side is null).
    const RELAY = { protocol: "anthropic", url: "https://relay.example.com/v1/messages", state: "unverified" };
    expect(destinationChanges({ interfaces: one, models }, { interfaces: one, models: [pinned] }, agents).map((c) => [c.model, c.from, c.to])).toEqual([
      ["claude-sonnet-5-5", RELAY, null],
    ]);
    expect(destinationChanges({ interfaces: one, models: [pinned] }, { interfaces: one, models }, agents).map((c) => [c.model, c.from, c.to])).toEqual([
      ["claude-sonnet-5-5", null, RELAY],
    ]);
  });

  it("a Gemini destination is the streaming URL the SDK uses, including a model already given as a path", () => {
    const interfaces = { baseUrl: "https://relay.example.com", baseAsTyped: false, endpoints: [{ protocol: "gemini" as const, baseUrl: null }] };
    const models = [model("models/first"), model("second")];
    const changes = destinationChanges({ interfaces, models }, { interfaces: { ...interfaces, baseUrl: "https://relay.example.com/team" }, models },
      models.map((m) => ({ id: m.name, name: m.name, model: m.name })));
    expect(changes.map((c) => c.to?.url)).toEqual([
      "https://relay.example.com/team/v1beta/models/first:streamGenerateContent?alt=sse",
      "https://relay.example.com/team/v1beta/models/second:streamGenerateContent?alt=sse",
    ]);
  });

  it("an edit that moves a live Agent is 409 route_change with its Agents and writes nothing; with confirm it is written; a rename asks nothing", async () => {
    const owner = await signUp(app, "pe_route");
    const made = await create(owner, { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", models: [model("gpt-6")] });
    const agent = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.id, model: "gpt-6" }, persona: "简短。" });
    const before = await endpointsOf(made.id);
    const name = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [agent.id])).rows[0]!.n;
    const change = { interfaces: ["openai_chat", "anthropic"] as const, models: [model("gpt-6", { interface: "openai_chat" })] };
    const answer = await refusal(update(owner, made.id, { ...change, confirm: false }));
    expect(answer).toEqual({
      status: 409,
      code: "route_change",
      details: {
        changes: [
          {
            model: "gpt-6",
            agents: [{ id: agent.id, name }],
            from: { protocol: "anthropic", url: "https://relay.example.com/v1/messages", state: "unverified" },
            to: { protocol: "openai_chat", url: "https://relay.example.com/v1/chat/completions", state: "unverified" },
          },
        ],
      },
    });
    expect(await endpointsOf(made.id)).toEqual(before);
    expect((await update(owner, made.id, { name: "renamed", confirm: false })).name).toBe("renamed");
    const confirmed = await update(owner, made.id, { ...change, confirm: true });
    expect(confirmed.endpoints.map((e) => e.protocol)).toEqual(["openai_chat", "anthropic"]);
  });
});

/** Fix round 1 of T1 (prov-T1-review-codex.md): each BLOCK finding, shown first by the case that fails without its fix. */
describe("fix round 1", () => {
  const main = { url: "https://relay.example.com", asTyped: false };
  const CHAT = "https://relay.example.com/v1";
  const CLAUDE = "https://claude.example.net/v1";
  const learnedOf = async (id: string, name: string) =>
    ((await stored(id)).models as Array<{ name: string; learned?: unknown }>).find((m) => m.name === name)?.learned;
  /** Runs `body` in a transaction held open until `release`; `ready` settles once `body` has run. */
  function held<T>(body: (t: Parameters<Parameters<typeof db.tx>[0]>[0]) => Promise<T>) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let ran!: (value: T) => void;
    const ready = new Promise<T>((r) => (ran = r));
    const done = db.tx(async (t) => {
      ran(await body(t));
      await gate;
    });
    done.catch(() => {});
    return { ready, release: () => release(), done };
  }
  const settledWithin = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

  it("A3: the store asks for `confirm` of a caller that offers it (confirm: false); the route sends it (T5), so an edit that moves a live Agent is asked, and saved once confirmed", async () => {
    const owner = await signUp(app, "pe_fr_a3");
    const made = await api(app, owner, "POST", "/api/providers", providerBody({ protocol: "anthropic", models: [{ name: "gpt-6" }] }));
    expect(made.status).toBe(201);
    await mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.json.id, model: "gpt-6" }, persona: "简短。" });
    const edit = { baseUrl: "https://elsewhere.example.org/v1", apiKey: "sk-another-key-0000WXYZ" };
    const asked = await api(app, owner, "PATCH", `/api/providers/${made.json.id}`, edit);
    expect(asked).toMatchObject({ status: 409, json: { error: "route_change" } });
    const moved = await api(app, owner, "PATCH", `/api/providers/${made.json.id}`, { ...edit, confirm: asked.json.changes });
    expect(moved.status).toBe(200);
    // The same edit from a caller that offers the confirmation is asked.
    expect(await refusal(update(owner, made.json.id, { main: { url: "https://third.example.net", asTyped: false }, apiKey: "sk-third-key-0000QRST", confirm: false }))).toMatchObject({
      status: 409,
      code: "route_change",
    });
  });

  it("B1: a key saved while an address edit holds the row reads the interfaces that edit wrote — a removed override is not restored, nor the key authorised there", async () => {
    const owner = await signUp(app, "pe_fr_b1a");
    const made = await create(owner, { main, interfaces: ["openai_chat", "anthropic"], overrides: [{ protocol: "anthropic", baseUrl: CLAUDE }] });
    const edit = held((t) => updateProvider(t, owner.id, made.id, { overrides: [{ protocol: "anthropic", baseUrl: null }] }, secret()));
    await edit.ready;
    const rekey = update(owner, made.id, { apiKey: "sk-rotated-key-0000LMNO" });
    expect(await settledWithin(rekey, 500)).toBe(false);
    edit.release();
    await edit.done;
    const after = await rekey;
    expect(after.endpoints.map((e) => [e.protocol, e.override])).toEqual([
      ["openai_chat", null],
      ["anthropic", null],
    ]);
    expect(after.keyOrigins).toEqual(["https://relay.example.com"]);
  });

  it("B1: an Agent cannot take the provider between an edit's route check and its commit", async () => {
    const owner = await signUp(app, "pe_fr_b1b");
    const made = await create(owner, { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", models: [model("gpt-6")] });
    const edit = held((t) => updateProvider(t, owner.id, made.id, { interfaces: ["openai_chat", "anthropic"], confirm: false }, secret()));
    await edit.ready;
    const attach = mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.id, model: "gpt-6" }, persona: "简短。" });
    attach.catch(() => {});
    const early = await settledWithin(attach, 1500);
    edit.release();
    await edit.done;
    await attach;
    expect(early).toBe(false);
  });

  it("B2: a snapshot read at addresses the provider no longer has is listing_stale — stored, refreshed, or applied after an address edit", async () => {
    const owner = await signUp(app, "pe_fr_b2");
    const made = await create(owner, { main, interfaces: ["openai_chat"], models: [model("m")] });
    const atChat: ListingSnapshot = { entries: [{ name: "m", sources: [{ address: CHAT, kind: "list", declared: ["anthropic"] }] }], reads: [{ protocols: ["openai_chat"], address: CHAT, listed: true }] };
    const rev = await db.tx((t) => storeListing(t, owner.id, made.id, atChat));
    await update(owner, made.id, { main: { url: "https://elsewhere.example.org", asTyped: false }, apiKey: "sk-another-key-0000WXYZ" });
    // Applying the revision read before the edit.
    expect(await refusal(update(owner, made.id, { models: [model("m")], listingRev: rev }))).toMatchObject({ status: 409, code: "listing_stale" });
    // Storing, or refreshing with, a listing fetched at the old address.
    expect(await refusal(db.tx((t) => storeListing(t, owner.id, made.id, atChat)))).toMatchObject({ status: 409, code: "listing_stale" });
    expect(await refusal(db.tx((t) => mergeListedModels(t, owner.id, made.id, ["m"], { listing: atChat })))).toMatchObject({ status: 409, code: "listing_stale" });
    expect(((await stored(made.id)).models as Array<{ sources?: unknown }>)[0]!.sources).toBeUndefined();
    // One read at the address it has now is taken.
    const atNew: ListingSnapshot = {
      entries: [{ name: "m", sources: [{ address: "https://elsewhere.example.org/v1", kind: "list" }] }],
      reads: [{ protocols: ["openai_chat"], address: "https://elsewhere.example.org/v1", listed: true }],
    };
    expect((await db.tx((t) => mergeListedModels(t, owner.id, made.id, ["m"], { listing: atNew }))).models[0]!.sources).toEqual(atNew.entries[0]!.sources);
  });

  it("B3: a sync keeps only sources of a read that gave no list this time — not a retired address's, and a native read does not erase an OpenAI sibling's", () => {
    const interfaces = { baseUrl: "https://new.example.com", baseAsTyped: false, endpoints: [{ protocol: "openai_chat" as const, baseUrl: null }, { protocol: "anthropic" as const, baseUrl: null }] };
    // Listed before at a retired address, with a declaration; listed now at the new one, declaring nothing.
    const retired: ProviderModel = { ...model("m"), sources: [{ address: "https://old.example.com/v1", kind: "list", declared: ["anthropic"] }] };
    const now: ListingSnapshot = {
      entries: [{ name: "m", sources: [{ address: "https://new.example.com/v1", kind: "list" }] }],
      reads: [{ protocols: ["openai_chat", "anthropic"], address: "https://new.example.com/v1", listed: true }],
    };
    const [synced] = applyListing([retired], now);
    expect(synced!.sources).toEqual([{ address: "https://new.example.com/v1", kind: "list" }]);
    expect(modelRoute(synced!, interfaces)).toMatchObject({ via: "openai_chat" });

    // Same origin: OpenAI Chat at /v1 gave no list this time (its sibling's declaration stays); Anthropic at /anthropic did.
    const sibling = { address: "https://h.example.com/api/models", kind: "sibling" as const, declared: ["openai_chat" as const] };
    const both: ProviderModel = { ...model("s"), sources: [sibling, { address: "https://h.example.com/anthropic", kind: "list" }] };
    const native: ListingSnapshot = {
      entries: [{ name: "s", sources: [{ address: "https://h.example.com/anthropic", kind: "list" }] }],
      reads: [
        { protocols: ["openai_chat"], address: "https://h.example.com/v1", listed: false },
        { protocols: ["anthropic"], address: "https://h.example.com/anthropic", listed: true },
      ],
    };
    expect(applyListing([both], native)[0]!.sources).toEqual([{ address: "https://h.example.com/anthropic", kind: "list" }, sibling]);
  });

  it("B4: a reply records what it found against the interface it was called through, though an edit moved the model meanwhile", async () => {
    const owner = await signUp(app, "pe_fr_b4");
    const made = await create(owner, { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", models: [model("gpt-6")] });
    const agent = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.id, model: "gpt-6" }, persona: "简短。" });
    const sent = await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "查一下。", clientTxn: "pe-fr-b4" });
    expect(sent.status).toBe(201);
    const { db: pool, blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: pool, config: app.deps.config, blobs, realtime: app.realtime, conversations, reads, log: app.log });
    const run = (await port.claimNext())!;
    expect(run).not.toBeNull();
    expect(isRunEnd(await port.begin(run))).toBe(false);
    // Called through Anthropic; now OpenAI Chat is ticked and the model goes there.
    await update(owner, made.id, { interfaces: ["openai_chat", "anthropic"], confirm: true });
    await port.toolsUnusable(run, "refused");
    expect(await learnedOf(made.id, "gpt-6")).toEqual({ anthropic: { tools: false } });
    await port.release(run);
  });

  it("B5: with the owner's `tools: true`, a refusal is learned but tells nobody — what replies are offered did not change", async () => {
    const owner = await signUp(app, "pe_fr_b5");
    const made = await create(owner, { main, interfaces: ["openai_chat"], models: [model("said", { tools: true }), model("free")] });
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "said", "openai_chat"))).toBe(false);
    expect(await learnedOf(made.id, "said")).toEqual({ openai_chat: { tools: false } });
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "free", "openai_chat"))).toBe(true);
  });
});

/** Parked findings of the T1 / T4 / T5 re-reviews, closed on the night of 12-08. */
describe("parked findings (night of 12-08)", () => {
  const main = { url: "https://relay.example.com", asTyped: false };
  const CHAT = "https://relay.example.com/v1";
  const learnedOf = async (id: string, name: string) =>
    ((await stored(id)).models as Array<{ name: string; learned?: unknown }>).find((m) => m.name === name)?.learned;

  it("T1 B5: a refusal found on an interface the model no longer goes through is learned there, but tells nobody (replies go elsewhere now)", async () => {
    const owner = await signUp(app, "pe_nb5");
    const made = await create(owner, { main, interfaces: ["openai_chat", "anthropic"], models: [model("gpt-6")] });
    // gpt-6 goes through Chat (its family's); a reply begun on Anthropic before Chat was ticked finds it unable.
    expect(modelRoute(model("gpt-6"), { baseUrl: main.url, baseAsTyped: false, endpoints: [{ protocol: "openai_chat", baseUrl: null }, { protocol: "anthropic", baseUrl: null }] })).toMatchObject({ via: "openai_chat" });
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "gpt-6", "anthropic"))).toBe(false);
    expect(await learnedOf(made.id, "gpt-6")).toEqual({ anthropic: { tools: false } });
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "gpt-6", "openai_chat"))).toBe(true);
  });

  it("T5: a listing read with a key since saved again is stale: refresh and the list's store refuse it (listing_stale) and write nothing", async () => {
    const owner = await signUp(app, "pe_nt5");
    const made = await create(owner, { main, interfaces: ["openai_chat"], models: [model("m")] });
    const before = (await loadProviderForCall(db, owner.id, made.id, secret()))!;
    const snapshot: ListingSnapshot = { entries: [{ name: "n", sources: [{ address: CHAT, kind: "list" }] }], reads: [{ protocols: ["openai_chat"], address: CHAT, listed: true }] };
    await update(owner, made.id, { apiKey: "sk-rotated-key-0000LMNO" });
    expect(await refusal(db.tx((t) => mergeListedModels(t, owner.id, made.id, ["n"], { listing: snapshot, keyStamp: before.keyStamp })))).toMatchObject({ status: 409, code: "listing_stale" });
    expect(await refusal(db.tx((t) => storeListing(t, owner.id, made.id, snapshot, before.keyStamp)))).toMatchObject({ status: 409, code: "listing_stale" });
    expect((await stored(made.id)).listing_rev).toBe(0);
    expect(((await stored(made.id)).models as Array<{ name: string }>).map((m) => m.name)).toEqual(["m"]);
    const now = (await loadProviderForCall(db, owner.id, made.id, secret()))!;
    expect(now.keyStamp).not.toBe(before.keyStamp);
    expect((await db.tx((t) => mergeListedModels(t, owner.id, made.id, ["n"], { listing: snapshot, keyStamp: now.keyStamp }))).models.map((m) => m.name)).toEqual(["m", "n"]);
  });

  it("T4 A3: whether a model there is nothing to call on is read from the same row as the key that could not be opened — an edit between cannot turn it into provider_rejected", async () => {
    const owner = await signUp(app, "pe_na3");
    // Declared on Anthropic only, which this provider does not have: nothing to call (interface_off).
    const declared = { ...model("m"), sources: [{ address: CHAT, kind: "list" as const, declared: ["anthropic" as const] }] };
    const made = await create(owner, { main, interfaces: ["openai_chat"], models: [model("plain")] });
    await db.query("update providers set models = $2::jsonb where id = $1", [made.id, JSON.stringify([declared, model("plain")])]);
    const good = (await db.query<{ key_cipher: Buffer }>("select key_cipher from providers where id = $1", [made.id])).rows[0]!.key_cipher;
    await db.query("update providers set key_cipher = '\\x00'::bytea where id = $1", [made.id]);
    const config = app.deps.config;
    const agent = (name: string) => ({ ownerId: owner.id, model: { source: "provider" as const, providerId: made.id, model: name } });
    // Right after the row (and its key) is read, an edit saves the key again and ticks Anthropic.
    let first = true;
    const racing = {
      query: async (text: string, params?: unknown[]) => {
        const res = await db.query(text, params as never);
        if (first) {
          first = false;
          await db.query("update providers set key_cipher = $2 where id = $1", [made.id, good]);
          await db.query("insert into provider_endpoints (provider_id, protocol, base_url) values ($1, 'anthropic', null)", [made.id]);
        }
        return res;
      },
    } as unknown as Queryable;
    expect(await resolveModel(racing, config, agent("m"))).toBeNull();
    // A model there is something to call on, with a key that cannot be opened: still the key's failure.
    await db.query("delete from provider_endpoints where provider_id = $1 and protocol = 'anthropic'", [made.id]);
    await db.query("update providers set key_cipher = '\\x00'::bytea where id = $1", [made.id]);
    await expect(resolveModel(db, config, agent("plain"))).rejects.toBeInstanceOf(KeyUnreadableError);
  });
});
