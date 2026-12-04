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
  markToolsOff,
  markToolsOn,
  mergeListedModels,
  readListing,
  storeListing,
  toolsOf,
  updateProvider,
  type ListingSnapshot,
  type NewProvider,
  type ProviderModel,
  type ProviderPatch,
} from "../src/providers/store.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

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
    const merged = await db.tx((t) => mergeListedModels(t, owner.id, made.id, ["kept", "added"], 32000, { listing: snapshot }));
    expect(merged.models).toEqual([
      { ...model("kept", { tools: false }), sources: [{ address: CHAT, kind: "list" }] },
      { ...model("added", { contextTokens: 32000 }), sources: [{ address: CHAT, kind: "list", declared: ["openai_chat"] }] },
    ]);
    expect(merged.listingRev).toBe(1);
    // Without a listing it adds names as it always did.
    const plain = await db.tx((t) => mergeListedModels(t, owner.id, made.id, ["third"], 32000));
    expect(plain.models.map((m) => m.name)).toEqual(["kept", "added", "third"]);
  });
});

describe("what is learned is per interface", () => {
  it("markTools* write learned[protocol]; the owner's own word wins; without a protocol, the model's route", async () => {
    const owner = await signUp(app, "pe_learn");
    const made = await create(owner, {
      main: { url: "https://relay.example.com", asTyped: false },
      interfaces: ["openai_chat", "anthropic"],
      models: [model("gpt-6"), model("claude-sonnet-5-5"), model("said", { tools: true })],
    });
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "gpt-6", "anthropic"))).toBe(true);
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "gpt-6", "anthropic"))).toBe(false);
    expect(await db.tx((t) => markToolsOn(t, owner.id, made.id, "gpt-6", "openai_chat"))).toBe(true);
    expect(await db.tx((t) => markToolsOn(t, owner.id, made.id, "gpt-6", "openai_chat"))).toBe(false);
    // The owner said: nothing to learn on top of it.
    expect(await db.tx((t) => markToolsOn(t, owner.id, made.id, "said", "openai_chat"))).toBe(false);
    // No protocol: the one its route goes through (claude-sonnet-5-5 → Anthropic, by its family).
    expect(await db.tx((t) => markToolsOff(t, owner.id, made.id, "claude-sonnet-5-5"))).toBe(true);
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

describe("destination changes (route_change)", () => {
  it("the pure rule: a change of interface, of origin, or between usable and unavailable — per model, with its Agents; nothing else", () => {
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
        from: { protocol: "anthropic", origin: "https://relay.example.com" },
        to: { protocol: "openai_chat", origin: "https://relay.example.com" },
      },
    ]);
    // A new origin for the interface it goes through.
    const moved = { ...one, endpoints: [{ protocol: "anthropic" as const, baseUrl: "https://claude.example.net/v1" }] };
    expect(destinationChanges({ interfaces: one, models }, { interfaces: moved, models }, agents).map((c) => [c.model, c.to])).toEqual([
      ["gpt-6", { protocol: "anthropic", origin: "https://claude.example.net" }],
      ["claude-sonnet-5-5", { protocol: "anthropic", origin: "https://claude.example.net" }],
    ]);
    // Usable → unavailable: it declares only Gemini now.
    const declared = [pinned, { ...model("claude-sonnet-5-5"), sources: [{ address: "https://relay.example.com/v1", kind: "list" as const, declared: ["gemini" as const] }] }];
    expect(destinationChanges({ interfaces: one, models }, { interfaces: one, models: declared }, agents).map((c) => [c.model, c.from, c.to])).toEqual([
      ["claude-sonnet-5-5", { protocol: "anthropic", origin: "https://relay.example.com" }, null],
    ]);
    // A path on the same origin, a model no Agent uses, a model taken off the list: no change to ask about.
    const path = { ...one, endpoints: [{ protocol: "anthropic" as const, baseUrl: "https://relay.example.com/v2" }] };
    expect(destinationChanges({ interfaces: one, models }, { interfaces: path, models: [pinned] }, agents)).toEqual([]);
  });

  it("an edit that moves a live Agent is 409 route_change with its Agents and writes nothing; with confirm it is written; a rename asks nothing", async () => {
    const owner = await signUp(app, "pe_route");
    const made = await create(owner, { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", models: [model("gpt-6")] });
    const agent = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.id, model: "gpt-6" }, persona: "简短。" });
    const before = await endpointsOf(made.id);
    const name = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [agent.id])).rows[0]!.n;
    const answer = await refusal(update(owner, made.id, { interfaces: ["openai_chat", "anthropic"] }));
    expect(answer).toEqual({
      status: 409,
      code: "route_change",
      details: {
        changes: [
          {
            model: "gpt-6",
            agents: [{ id: agent.id, name }],
            from: { protocol: "anthropic", origin: "https://relay.example.com" },
            to: { protocol: "openai_chat", origin: "https://relay.example.com" },
          },
        ],
      },
    });
    expect(await endpointsOf(made.id)).toEqual(before);
    expect((await update(owner, made.id, { name: "renamed" })).name).toBe("renamed");
    const confirmed = await update(owner, made.id, { interfaces: ["openai_chat", "anthropic"], confirm: true });
    expect(confirmed.endpoints.map((e) => e.protocol)).toEqual(["openai_chat", "anthropic"]);
  });
});
