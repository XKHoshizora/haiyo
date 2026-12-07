import { afterAll, describe, expect, it } from "vitest";
import type { Protocol } from "../src/config.ts";
import { ratioKey } from "../src/metering/tokens.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { resolveModel } from "../src/models/resolve.ts";
import { sealKey } from "../src/providers/crypto.ts";
import { effectiveBaseUrl, legacyMainAddress } from "../src/providers/interfaces.ts";
import { createProvider, listProviders, loadProviderForCall } from "../src/providers/store.ts";
import { signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 085 (one provider, several interfaces: docs/design/2026-12-04-provider-endpoints.md §1). Up gives every old row one
 * interface, its old protocol, with NO stored override, and a main address from which that interface derives the old URL byte
 * for byte; pins every model to it as the migration's (`interfaceBy: "migration"`), moves a `tools` to what was learned there,
 * and keys token ratios by interface. Down writes back the first interface at its effective URL as it is then, and refuses
 * what it cannot restore unless forced. Through the real runner on this database; whatever happens, the last step puts every
 * migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "085_provider_endpoints";
const BEFORE = migrationBefore(NAME);
const secret = () => app.deps.config.providerKeySecret;
const FORCE = "-c app.provider_endpoints_force=on";

afterAll(async () => {
  delete process.env.PGOPTIONS;
  await runMigrations(url, { quiet: true });
});

/** 085 undone: whatever the folder holds after it taken back first (migration 086's test is its own), then 085's Down. */
const undo085 = async (): Promise<void> => {
  await undoAfter(url, NAME);
  await undoMigration(url, NAME, sure);
};
const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rowCount === 1;
const relation = async (name: string) => (await db.query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${name}`])).rows[0]!.t !== null;
/** What 085 adds and takes, as one comparable picture. */
const picture = async () => ({
  endpoints: await relation("provider_endpoints"),
  protocol: await column("providers", "protocol"),
  asTyped: await column("providers", "base_as_typed"),
  keyOrigins: await column("providers", "key_origins"),
  listing: await column("providers", "listing"),
  listingRev: await column("providers", "listing_rev"),
});
const UP = { endpoints: true, protocol: false, asTyped: true, keyOrigins: true, listing: true, listingRev: true };
const DOWN = { endpoints: false, protocol: true, asTyped: false, keyOrigins: false, listing: false, listingRev: false };

/** A provider row as the code before 085 wrote it (its key sealed for it, as `createProvider` sealed it). */
async function oldRow(ownerId: string, name: string, protocol: Protocol, baseUrl: string, models: unknown = []): Promise<string> {
  const id = (await db.query<{ id: string }>("select gen_random_uuid()::text as id")).rows[0]!.id;
  await db.query(
    `insert into providers (id, owner_id, name, protocol, base_url, key_cipher, key_last4, models) values ($1, $2, $3, $4, $5, $6, 'wxyz', $7::jsonb)`,
    [id, ownerId, name, protocol, baseUrl, sealKey("sk-old-key-wxyz", secret(), { ownerId, providerId: id }), JSON.stringify(models)],
  );
  return id;
}
const rowOf = async (id: string) =>
  (
    await db.query<{ base_url: string; base_as_typed: boolean; key_origins: string[]; listing: unknown; listing_rev: number; models: unknown }>(
      "select base_url, base_as_typed, key_origins, listing, listing_rev, models from providers where id = $1",
      [id],
    )
  ).rows[0]!;
const endpointsOf = async (id: string) =>
  (await db.query<{ protocol: string; base_url: string | null }>("select protocol, base_url from provider_endpoints where provider_id = $1 order by protocol", [id])).rows;
const oldOf = async (id: string) =>
  (await db.query<{ protocol: string; base_url: string; models: unknown }>("select protocol, base_url, models from providers where id = $1", [id])).rows[0]!;
const ratios = async () => (await db.query<{ key: string; samples: number }>("select key, samples from token_ratios order by key")).rows;

/** Old rows as the code before 085 stored them: a `/v1`, a `/v1beta`, a `/api/paas/v4`, as-typed ones, and the edge cases of §1. */
const OLD: ReadonlyArray<readonly [Protocol, string]> = [
  ["openai_chat", "https://h1.example.com/v1"],
  ["openai_responses", "https://h2.example.com/v1"],
  ["anthropic", "https://api.anthropic.example.com/v1"],
  ["gemini", "https://generativelanguage.example.com/v1beta"],
  ["gemini", "https://h3.example.com/v1"],
  ["openai_chat", "https://open.bigmodel.example.cn/api/paas/v4"],
  ["openai_chat", "https://h4.example.com/team//v1"],
  ["gemini", "https://h5.example.com//v1beta"],
  ["openai_chat", "https://h6.example.com/v1/openai/v1"],
  ["anthropic", "https://h7.example.com/anthropic"],
  ["openai_chat", "https://h8.example.com"],
  ["openai_chat", "https://h9.example.com:8443/v1"],
  ["openai_responses", "https://h10.example.com/v2beta3"],
];

describe("085: one provider, several interfaces", () => {
  it("is applied (the last migration or under the folder's later ones) and has added everything; its Down is declared (refusal, force, what is lost)", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await picture()).toEqual(UP);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/provider_endpoints_force/);
    expect(removes).toMatch(/more than one interface/);
    expect(removes).toMatch(/learned/);
    expect(removes).toMatch(/declar/);
  });

  it("Up: every old URL reproduced byte for byte with no override; key origins; pins marked migration; tools moved to learned; ratios rekeyed; the store reads what it read", async () => {
    const owner = await signUp(app, "m83_up");
    try {
      await undo085();
      expect(await last()).toBe(BEFORE);
      expect(await picture()).toEqual(DOWN);

      const ids: string[] = [];
      for (const [i, [protocol, old]] of OLD.entries()) ids.push(await oldRow(owner.id, `p${i}`, protocol, old));
      const pinned = await oldRow(owner.id, "pinned", "anthropic", "https://relay.example.com/v1", [
        { name: "gpt-x", vision: false, pdf: false, reasoning: false, contextTokens: 8000, tools: false },
        { name: "plain", vision: true, pdf: false, reasoning: false, contextTokens: 8000 },
        { name: "able", vision: false, pdf: false, reasoning: false, contextTokens: 8000, tools: true },
        42,
      ]);
      await db.query(
        "insert into token_ratios (key, ratio, samples, updated_at) values ($1, 1.2, 7, now()), ($2, 0.9, 5, now()), ('site:fast', 1.1, 9, now())",
        [`provider:${pinned}:gpt-x`, `provider:${ids[3]}:gem:ini`],
      );

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await picture()).toEqual(UP);

      for (const [i, [protocol, old]] of OLD.entries()) {
        const row = await rowOf(ids[i]!);
        const expected = legacyMainAddress(protocol, old);
        // The SQL is the TS rule, and the one interface derives its old URL, with no override.
        expect({ old, main: row.base_url, asTyped: row.base_as_typed }).toEqual({ old, main: expected.url, asTyped: expected.asTyped });
        expect(await endpointsOf(ids[i]!)).toEqual([{ protocol, base_url: null }]);
        expect(effectiveBaseUrl(row.base_url, row.base_as_typed, protocol, null)).toBe(old);
        expect(row.key_origins).toEqual([new URL(old).origin]);
        expect([row.listing, row.listing_rev]).toEqual([null, 0]);
        // What a reply or a test calls: the same protocol and URL as before.
        const call = (await loadProviderForCall(db, owner.id, ids[i]!, secret()))!;
        expect({ protocol: call.protocol, baseUrl: call.baseUrl, apiKey: call.apiKey }).toEqual({ protocol, baseUrl: old, apiKey: "sk-old-key-wxyz" });
      }
      // The §1 cases spelled out.
      const main = async (i: number) => {
        const r = await rowOf(ids[i]!);
        return [r.base_url, r.base_as_typed];
      };
      expect(await main(0)).toEqual(["https://h1.example.com", false]);
      expect(await main(3)).toEqual(["https://generativelanguage.example.com", false]);
      expect(await main(4)).toEqual(["https://h3.example.com/v1", false]);
      expect(await main(5)).toEqual(["https://open.bigmodel.example.cn/api/paas/v4", false]);
      expect(await main(6)).toEqual(["https://h4.example.com/team/", false]);
      expect(await main(7)).toEqual(["https://h5.example.com/", false]);
      expect(await main(8)).toEqual(["https://h6.example.com/v1/openai/v1", false]);
      expect(await main(9)).toEqual(["https://h7.example.com/anthropic", true]);
      expect(await main(10)).toEqual(["https://h8.example.com", true]);

      // Pins marked as the migration's; a `tools` is what was learned on that interface; what is no model stays as it was.
      expect((await rowOf(pinned)).models).toEqual([
        { name: "gpt-x", vision: false, pdf: false, reasoning: false, contextTokens: 8000, interface: "anthropic", interfaceBy: "migration", learned: { anthropic: { tools: false } } },
        { name: "plain", vision: true, pdf: false, reasoning: false, contextTokens: 8000, interface: "anthropic", interfaceBy: "migration" },
        { name: "able", vision: false, pdf: false, reasoning: false, contextTokens: 8000, interface: "anthropic", interfaceBy: "migration", learned: { anthropic: { tools: true } } },
        42,
      ]);
      const listed = (await listProviders(db, owner.id)).find((p) => p.id === pinned)!;
      expect(listed.models.map((m) => [m.name, m.interface, m.interfaceBy, m.tools, m.learned])).toEqual([
        ["gpt-x", "anthropic", "migration", undefined, { anthropic: { tools: false } }],
        ["plain", "anthropic", "migration", undefined, undefined],
        ["able", "anthropic", "migration", undefined, { anthropic: { tools: true } }],
      ]);
      expect([listed.protocol, listed.baseUrl]).toEqual(["anthropic", "https://relay.example.com/v1"]);
      // A reply on each resolves as before: the same protocol and address, tools offered as the old `tools` said, and the ratio
      // it reads is the one it learned before (rekeyed below).
      const resolved = async (name: string) => {
        const r = (await resolveModel(db, app.deps.config, { ownerId: owner.id, model: { source: "provider", providerId: pinned, model: name } }))!;
        return { protocol: r.call.protocol, baseUrl: r.call.baseUrl, tools: r.tools, toolsUnknown: r.toolsUnknown, ratioKey: ratioKey(r) };
      };
      const at = { protocol: "anthropic", baseUrl: "https://relay.example.com/v1" };
      expect(await resolved("gpt-x")).toEqual({ ...at, tools: false, toolsUnknown: false, ratioKey: `provider:${pinned}:anthropic:gpt-x` });
      expect(await resolved("plain")).toEqual({ ...at, tools: true, toolsUnknown: true, ratioKey: `provider:${pinned}:anthropic:plain` });
      expect(await resolved("able")).toEqual({ ...at, tools: true, toolsUnknown: false, ratioKey: `provider:${pinned}:anthropic:able` });

      // Ratios keyed by interface; a site model's untouched.
      expect(await ratios()).toEqual(
        [
          { key: `provider:${pinned}:anthropic:gpt-x`, samples: 7 },
          { key: `provider:${ids[3]}:gemini:gem:ini`, samples: 5 },
          { key: "site:fast", samples: 9 },
        ].sort((a, b) => (a.key < b.key ? -1 : 1)),
      );
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  it("Down is exact: the first interface at its effective URL as it is then (as typed: without `#`), tools back from what was learned there, ratios back; Up again gives the same", async () => {
    const owner = await signUp(app, "m83_down");
    const make = (name: string, main: string, asTyped: boolean, interfaces: Protocol[], overrides: Array<{ protocol: Protocol; baseUrl: string }> = [], models: unknown[] = []) =>
      db.tx((t) => createProvider(t, owner.id, { name, apiKey: "sk-new-key-1234", main: { url: main, asTyped }, interfaces, overrides, models: models as never }, secret()));
    const typed = await make("typed", "https://a.example.com/openai", true, ["anthropic"]);
    const paas = await make("paas", "https://open.bigmodel.example.cn/api/paas/v4", false, ["openai_chat"]);
    const gem = await make("gem", "https://c.example.com", false, ["gemini"]);
    const same = await make("same", "https://d.example.com", false, ["openai_responses"], [{ protocol: "openai_responses", baseUrl: "https://d.example.com/v1" }]);
    // What was learned on its interface, and the owner's own word on another model.
    await db.query("update providers set models = $2::jsonb where id = $1", [
      gem.id,
      JSON.stringify([
        { name: "g1", vision: false, pdf: false, reasoning: false, contextTokens: 8000, interface: "gemini", interfaceBy: "migration", learned: { gemini: { tools: false } } },
        { name: "g2", vision: false, pdf: false, reasoning: false, contextTokens: 8000, tools: true, learned: { gemini: { tools: false } } },
        { name: "g3", vision: false, pdf: false, reasoning: false, contextTokens: 8000, interface: "gemini" },
      ]),
    ]);
    await db.query("insert into token_ratios (key, ratio, samples, updated_at) values ($1, 1.3, 6, now())", [`provider:${gem.id}:gemini:g1`]);
    try {
      await undo085();
      expect(await picture()).toEqual(DOWN);
      expect(await oldOf(typed.id)).toMatchObject({ protocol: "anthropic", base_url: "https://a.example.com/openai" });
      expect(await oldOf(paas.id)).toMatchObject({ protocol: "openai_chat", base_url: "https://open.bigmodel.example.cn/api/paas/v4" });
      expect(await oldOf(gem.id)).toEqual({
        protocol: "gemini",
        base_url: "https://c.example.com/v1beta",
        models: [
          { name: "g1", vision: false, pdf: false, reasoning: false, contextTokens: 8000, tools: false },
          { name: "g2", vision: false, pdf: false, reasoning: false, contextTokens: 8000, tools: true },
          { name: "g3", vision: false, pdf: false, reasoning: false, contextTokens: 8000 },
        ],
      });
      expect(await oldOf(same.id)).toMatchObject({ protocol: "openai_responses", base_url: "https://d.example.com/v1" });
      expect(await ratios()).toEqual([{ key: `provider:${gem.id}:g1`, samples: 6 }]);

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      const back = async (id: string) => {
        const r = await rowOf(id);
        return { main: r.base_url, asTyped: r.base_as_typed, endpoints: await endpointsOf(id) };
      };
      expect(await back(typed.id)).toEqual({ main: "https://a.example.com/openai", asTyped: true, endpoints: [{ protocol: "anthropic", base_url: null }] });
      expect(await back(paas.id)).toEqual({ main: "https://open.bigmodel.example.cn/api/paas/v4", asTyped: false, endpoints: [{ protocol: "openai_chat", base_url: null }] });
      expect(await back(gem.id)).toEqual({ main: "https://c.example.com", asTyped: false, endpoints: [{ protocol: "gemini", base_url: null }] });
      // The override equal to what is derived is not kept: the same URL, derived.
      expect(await back(same.id)).toEqual({ main: "https://d.example.com", asTyped: false, endpoints: [{ protocol: "openai_responses", base_url: null }] });
      expect(await ratios()).toEqual([{ key: `provider:${gem.id}:gemini:g1`, samples: 6 }]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  it("Down refuses a second interface, an override of its own, an owner's pin, a declaration or something learned elsewhere — unless forced, and then keeps the first interface", async () => {
    const owner = await signUp(app, "m83_refuse");
    const two = await db.tx((t) =>
      createProvider(
        t,
        owner.id,
        {
          name: "two",
          apiKey: "sk-new-key-1234",
          main: { url: "https://two.example.com", asTyped: false },
          interfaces: ["anthropic", "openai_responses"],
          overrides: [{ protocol: "openai_responses", baseUrl: "https://other.example.com/v1" }],
          models: [],
        },
        secret(),
      ),
    );
    const refused = async (pattern: RegExp) => {
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(pattern);
      expect(await last()).toBe(NAME);
      expect(await picture()).toEqual(UP);
    };
    try {
      // (Once: what the folder holds after 085 is taken back, so each refusal below meets 085 as the last migration applied.)
      await undoAfter(url, NAME);
      await refused(/more than one interface/);
      await db.query("delete from provider_endpoints where provider_id = $1 and protocol = 'anthropic'", [two.id]);
      await refused(/its own address/);
      await db.query("update provider_endpoints set base_url = null where provider_id = $1", [two.id]);

      const base = { vision: false, pdf: false, reasoning: false, contextTokens: 8000 };
      for (const entry of [
        { name: "m", ...base, interface: "openai_responses", interfaceBy: "owner" },
        { name: "m", ...base, sources: [{ address: "https://two.example.com/v1", kind: "list", declared: ["openai_responses"] }] },
        { name: "m", ...base, learned: { anthropic: { tools: false } } },
      ]) {
        await db.query("update providers set models = $2::jsonb where id = $1", [two.id, JSON.stringify([entry])]);
        await refused(/owner|declaration|learned/);
      }

      // Forced: what it cannot restore is lost, and the first interface stays at its effective URL.
      await db.query("insert into provider_endpoints (provider_id, protocol, base_url) values ($1, 'gemini', 'https://g.example.com/v9')", [two.id]);
      await db.query("insert into token_ratios (key, ratio, samples, updated_at) values ($1, 1.1, 5, now()), ($2, 1.2, 5, now())", [
        `provider:${two.id}:openai_responses:m`,
        `provider:${two.id}:gemini:m`,
      ]);
      process.env.PGOPTIONS = FORCE;
      try {
        await undoMigration(url, NAME, sure);
      } finally {
        delete process.env.PGOPTIONS;
      }
      expect(await last()).toBe(BEFORE);
      expect(await oldOf(two.id)).toEqual({
        protocol: "openai_responses",
        base_url: "https://two.example.com/v1",
        // What was learned on Anthropic, which is not its first interface, is lost.
        models: [{ name: "m", ...base }],
      });
      expect(await ratios()).toEqual([{ key: `provider:${two.id}:m`, samples: 5 }]);
    } finally {
      delete process.env.PGOPTIONS;
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  // Fix round 1 (prov-T1-review-codex.md B6): a Chat provider with models `m` and `openai_chat:m` — Up's new key for `m` is the
  // old key of `openai_chat:m`, and Down's new key for `openai_chat:m` is Up's key for `m`.
  it("ratio keys that meet across the rekeying: Up and Down each keep both, with their values", async () => {
    const owner = await signUp(app, "m83_ratios");
    const values = async () => (await db.query<{ key: string; ratio: number; samples: number }>("select key, ratio::float8 as ratio, samples from token_ratios order by key")).rows;
    try {
      await undo085();
      const id = await oldRow(owner.id, "meet", "openai_chat", "https://meet.example.com/v1");
      await db.query("insert into token_ratios (key, ratio, samples, updated_at) values ($1, 1.25, 7, now()), ($2, 0.75, 3, now())", [`provider:${id}:m`, `provider:${id}:openai_chat:m`]);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await values()).toEqual([
        { key: `provider:${id}:openai_chat:m`, ratio: 1.25, samples: 7 },
        { key: `provider:${id}:openai_chat:openai_chat:m`, ratio: 0.75, samples: 3 },
      ]);
      await undo085();
      expect(await values()).toEqual([
        { key: `provider:${id}:m`, ratio: 1.25, samples: 7 },
        { key: `provider:${id}:openai_chat:m`, ratio: 0.75, samples: 3 },
      ]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  // Fix round 1 (B7): the final check counts every original provider, one whose interface row is missing too.
  it("Up raises, and changes nothing, when a provider ends without its interface row", async () => {
    const owner = await signUp(app, "m83_missing");
    try {
      await undo085();
      await oldRow(owner.id, "kept", "openai_chat", "https://kept.example.com/v1");
      await oldRow(owner.id, "lost", "openai_chat", "https://lost.example.com/v1");
      // A fault only a test makes: the row's interface goes as Up rewrites the row.
      await db.query("create function public.m83_lose() returns trigger language plpgsql as $f$ begin delete from provider_endpoints where provider_id = new.id; return new; end $f$");
      await db.query("create trigger m83_lose after update on providers for each row when (new.name = 'lost') execute function public.m83_lose()");
      try {
        await expect(runMigrations(url, { quiet: true })).rejects.toThrow(/would not keep their request URL/);
        expect(await last()).toBe(BEFORE);
        expect(await picture()).toEqual(DOWN);
      } finally {
        await db.query("drop trigger if exists m83_lose on providers");
        await db.query("drop function if exists public.m83_lose()");
      }
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
